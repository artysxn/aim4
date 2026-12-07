// Parse and normalize a pack geometry group off the main thread (mapLoader.js
// TileWorkers). The main thread fetches the group and hands over its bytes;
// the tiles come back as plain arrays (tileData.js), moved, not copied.

import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { tileRecords } from './tileData.js';

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);
let materials = [];
let probeAmbient = false;

self.onmessage = (e) => {
  const d = e.data || {};
  if (d.type === 'init') {
    materials = d.materials || [];
    probeAmbient = !!d.probeAmbient;
    return;
  }
  const fail = (err) => self.postMessage({ id: d.id, ok: false, error: String(err?.message || err || 'tile parse failed') });
  loader.parse(
    d.buf,
    '',
    (gltf) => {
      try {
        const tiles = tileRecords(gltf.scene, { materials, probeAmbient, sky: !!d.sky });
        const transfer = [];
        for (const t of tiles) {
          for (const a of t.attrs) transfer.push(a.array.buffer);
          transfer.push(t.index.buffer);
        }
        self.postMessage({ id: d.id, ok: true, tiles }, transfer);
      } catch (err) {
        fail(err);
      }
    },
    fail
  );
};
