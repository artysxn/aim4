# ---------------------------------------------------------------------------
# demoparser/adapters/awpy_bridge.py
# The Python half of the Awpy 3 adapter (see awpy.js, which owns this process).
#
# Awpy is a Python package around a Rust parser, so the Node backend cannot
# call it in process. This script is started once per parse, keeps the demo
# open, and answers requests on stdin with one JSON line each on stdout:
#
#   {"op":"open","file":"/abs/match.dem","tmp":"/abs/tmpdir"}
#   {"op":"tables"}                     every event table, written as JSON
#   {"op":"snap","ticks":[...]}         player state at a few exact ticks
#   {"op":"ticks","start":a,"end":b}    every tick of a window, as raw columns
#   {"op":"close"}
#
# Small answers travel in the reply line. Large ones (tables, tick columns) go
# to a file in the temp directory and the reply carries its path, so a million
# rows never pass through a JSON string.
#
# Nothing here decides what a round is or how a record is packed. It only
# reads, renames nothing, and hands columns over; awpy.js turns them into the
# rows the shared assembler expects.
#
# Needs:  pip install -r server/demoparser/requirements-awpy.txt
# ---------------------------------------------------------------------------

import json
import os
import sys

import numpy as np
import polars as pl

import awpy
from awpy import Demo

# Raw game events the assembler reads. Awpy only has the ones a demo recorded,
# so every name here is optional.
RAW_EVENTS = [
    "player_death",
    "weapon_fire",
    "player_hurt",
    "item_pickup",
    "item_remove",
    "bomb_exploded",
    "entity_killed",
    "smokegrenade_detonate",
    "hegrenade_detonate",
    "flashbang_detonate",
    "decoy_started",
    "inferno_startburn",
]

# Dataset -> the columns the adapter uses. Anything else Awpy computes for
# these tables (names, entity serials, trade flags) is left behind.
DATASETS = {
    "rounds": [
        "round_num",
        "start_tick",
        "freeze_end_tick",
        "end_tick",
        "official_end_tick",
        "winner",
        "winner_side",
        "reason",
        "is_knife_round",
    ],
    # Kills and damages are read from the raw events, which is what the site
    # has always stored. These tables are here for the steamids: the same rows,
    # in the same order, with the players resolved.
    "kills": [
        "tick",
        "attacker_steamid",
        "victim_steamid",
        "assister_steamid",
        "weapon",
        "headshot",
        "noscope",
        "penetrated",
        "thrusmoke",
    ],
    "damages": [
        "tick",
        "attacker_steamid",
        "victim_steamid",
        "weapon",
        "dmg_health",
        "hitgroup",
    ],
    "shots": ["tick", "steamid", "weapon", "x", "y", "z", "pitch", "yaw"],
    "bomb": ["tick", "event", "steamid", "bombsite", "x", "y", "z"],
    # One row per projectile per tick it MOVED. start_tick and end_tick are the
    # entity's lifetime, which awpy.js uses to put the resting ticks back.
    "grenades": [
        "tick",
        "thrower_steamid",
        "type",
        "entity_id",
        "x",
        "y",
        "z",
        "start_tick",
        "end_tick",
    ],
}

# Per-tick fields that are not in Awpy's snapshot table, read by their network
# names. The duck amount is the continuous 0..1 crouch the 3D viewer needs.
PROP_DUCK_AMOUNT = "m_pMovementServices.m_flDuckAmount"
PROP_LIFE_STATE = "m_lifeState"

SIDE_TO_TEAM = {"terrorist": 2, "counter-terrorist": 3}

state = {"demo": None, "tmp": None, "extra": None, "seq": 0}


def reply(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, allow_nan=False) + "\n")
    sys.stdout.flush()


def out_path(stem, ext):
    state["seq"] += 1
    return os.path.join(state["tmp"], f"{stem}-{state['seq']}.{ext}")


def json_safe(df):
    """Columns as plain lists. 64-bit ids become strings: a steamid64 does not
    survive a JavaScript number."""
    casts = []
    for name, dtype in df.schema.items():
        if dtype == pl.UInt64:
            casts.append(pl.col(name).cast(pl.String))
        elif dtype in (pl.Float32, pl.Float64):
            # NaN is not JSON. A missing coordinate reads as null instead.
            casts.append(pl.col(name).cast(pl.Float64).fill_nan(None))
    if casts:
        df = df.with_columns(casts)
    return {name: df[name].to_list() for name in df.columns}


def op_open(req):
    demo = Demo(req["file"])
    state["demo"] = demo
    state["tmp"] = req["tmp"]
    state["extra"] = None
    header = dict(demo.header)
    return {
        "header": header,
        "tickRate": float(demo.tick_rate),
        "version": awpy.__version__,
        "polars": pl.__version__,
    }


def with_player_state(demo, df, steam_col):
    """Add where the acting player stood and looked one tick before each row.

    The site's shot and bomb events have always carried the player's state as
    of the tick BEFORE the event (that is what demoparser2 attaches to a game
    event), and everything measured from them since assumes it: a shot's view
    angles are the ones the bullet left with, before that tick's recoil.
    Awpy's own tables report the tick of the event itself, one frame later, so
    the earlier state is read back here. Rows with no state a tick earlier
    keep the columns null and the caller falls back to Awpy's values.
    """
    extra = ["px", "py", "pz", "ppitch", "pyaw"]
    if df.height == 0:
        return df.with_columns([pl.lit(None, dtype=pl.Float32).alias(c) for c in extra])
    prev = sorted({t - 1 for t in df["tick"].to_list() if t is not None and t > 0})
    if not prev:
        return df.with_columns([pl.lit(None, dtype=pl.Float32).alias(c) for c in extra])
    snap = demo.snapshots(ticks=prev).select(
        (pl.col("tick") + 1).cast(df.schema["tick"]).alias("tick"),
        pl.col("steamid").alias(steam_col),
        pl.col("x").alias("px"),
        pl.col("y").alias("py"),
        pl.col("z").alias("pz"),
        pl.col("pitch").alias("ppitch"),
        pl.col("yaw").alias("pyaw"),
    )
    return df.join(snap, on=["tick", steam_col], how="left", maintain_order="left")


def op_tables(_req):
    demo = state["demo"]
    demo.load(*DATASETS.keys())
    tables = {}
    for name, cols in DATASETS.items():
        df = getattr(demo, name)
        have = [c for c in cols if c in df.columns]
        df = df.select(have)
        if name in ("shots", "bomb"):
            df = with_player_state(demo, df, "steamid")
        tables[name] = json_safe(df)

    raw = {}
    events = demo.events
    for name in RAW_EVENTS:
        if name in events:
            raw[name] = json_safe(events[name])

    path = out_path("tables", "json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"datasets": tables, "raw": raw}, f, ensure_ascii=False, allow_nan=False)
    return {"file": path, "eventNames": list(events.names)}


def op_snap(req):
    """Player state at a handful of exact ticks: the roster probe and the
    freezetime loadouts. Small enough to answer inline."""
    ticks = [int(t) for t in req["ticks"]]
    if not ticks:
        return {"rows": {}}
    df = state["demo"].snapshots(ticks=ticks)
    df = df.select(
        "tick",
        "steamid",
        "name",
        "side",
        "health",
        "x",
        "y",
        "z",
        "money",
        "equipment_value",
        "inventory",
        # The inventory string names each item once. Flashbangs are the one
        # thing a player can carry two of, and this is how many.
        "flashbangs",
    )
    return {"rows": json_safe(df)}


def extra_props():
    """Whole-match columns Awpy's snapshots do not carry. One pass over the
    demo, kept for the life of the process and joined into each window."""
    if state["extra"] is None:
        df = state["demo"].ticks([PROP_DUCK_AMOUNT, PROP_LIFE_STATE])
        state["extra"] = df.select(
            pl.col("tick").cast(pl.Int32),
            "steamid",
            pl.col(PROP_DUCK_AMOUNT).cast(pl.Float32, strict=False).alias("duck"),
            pl.col(PROP_LIFE_STATE).cast(pl.Int32, strict=False).alias("life"),
        )
    return state["extra"]


def dictionary(series):
    """Distinct values in first-seen order, and each row's index into them.
    Null maps to the last slot + 1 (the caller reads that as "none")."""
    values = series.unique(maintain_order=True).drop_nulls().to_list()
    lookup = pl.DataFrame(
        {"_v": pl.Series(values, dtype=series.dtype), "_i": np.arange(len(values), dtype=np.uint32)}
    )
    idx = (
        pl.DataFrame({"_v": series})
        .join(lookup, on="_v", how="left", maintain_order="left")["_i"]
        .fill_null(len(values))
    )
    return values, idx


def op_ticks(req):
    start, end = int(req["start"]), int(req["end"])
    demo = state["demo"]
    df = demo.snapshots(start_tick=start, end_tick=end)
    df = df.join(extra_props(), on=["tick", "steamid"], how="left", maintain_order="left")

    players, pidx = dictionary(df["steamid"])
    weapons, widx = dictionary(df["active_weapon"])

    def b(name):
        return df[name].fill_null(False)

    bits = (
        b("is_scoped").cast(pl.UInt16) * 1
        + b("is_defusing").cast(pl.UInt16) * 2
        + b("has_helmet").cast(pl.UInt16) * 4
        + b("has_bomb").cast(pl.UInt16) * 8
        + b("is_crouched").cast(pl.UInt16) * 16
        + b("is_jumping").cast(pl.UInt16) * 32
        # m_lifeState 0 = alive. Missing reads as alive, and health decides.
        + (df["life"].fill_null(0) == 0).cast(pl.UInt16) * 64
    )
    team = df["side"].replace_strict(SIDE_TO_TEAM, default=0, return_dtype=pl.UInt8)

    def f32(name):
        return df[name].cast(pl.Float32).fill_null(0.0).fill_nan(0.0).to_numpy().astype("<f4")

    def i16(name):
        return df[name].fill_null(0).clip(-32768, 32767).to_numpy().astype("<i2")

    columns = [
        ("tick", "i32", df["tick"].to_numpy().astype("<i4")),
        ("x", "f32", f32("x")),
        ("y", "f32", f32("y")),
        ("z", "f32", f32("z")),
        ("pitch", "f32", f32("pitch")),
        ("yaw", "f32", f32("yaw")),
        ("duck", "f32", f32("duck")),
        ("flash", "f32", f32("flash_duration")),
        ("health", "i16", i16("health")),
        ("armor", "i16", i16("armor")),
        ("weapon", "u16", widx.to_numpy().astype("<u2")),
        ("bits", "u16", bits.to_numpy().astype("<u2")),
        ("player", "u8", pidx.to_numpy().astype("u1")),
        ("team", "u8", team.to_numpy().astype("u1")),
    ]

    path = out_path("ticks", "bin")
    layout = []
    offset = 0
    with open(path, "wb") as f:
        for name, dtype, arr in columns:
            # Every column starts on an 8-byte boundary so the reader can lay a
            # typed array straight over the file's buffer.
            pad = (-offset) % 8
            if pad:
                f.write(b"\0" * pad)
                offset += pad
            data = arr.tobytes()
            f.write(data)
            layout.append({"name": name, "dtype": dtype, "offset": offset})
            offset += len(data)

    return {
        "file": path,
        "rows": df.height,
        "columns": layout,
        "players": [str(p) for p in players],
        "names": dict(
            zip(
                (str(s) for s in df["steamid"].unique(maintain_order=True).to_list()),
                df.unique(subset="steamid", keep="first", maintain_order=True)["name"].to_list(),
            )
        ),
        "weapons": weapons,
    }


OPS = {"open": op_open, "tables": op_tables, "snap": op_snap, "ticks": op_ticks}


def main():
    # One line that proves the interpreter and both packages load, so the
    # adapter can tell "Awpy is missing" from "this demo is broken".
    reply({"ready": True, "version": awpy.__version__, "polars": pl.__version__})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError as err:
            reply({"ok": False, "error": f"bad request: {err}"})
            continue
        op = req.get("op")
        if op == "close":
            reply({"ok": True, "id": req.get("id")})
            break
        fn = OPS.get(op)
        if fn is None:
            reply({"ok": False, "id": req.get("id"), "error": f"unknown op {op!r}"})
            continue
        try:
            reply({"ok": True, "id": req.get("id"), **fn(req)})
        except Exception as err:  # noqa: BLE001 - every failure goes back to Node
            reply({"ok": False, "id": req.get("id"), "error": f"{type(err).__name__}: {err}"})


if __name__ == "__main__":
    main()
