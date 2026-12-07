// ---------------------------------------------------------------------------
// src/site/changelogData.js
// The changelog, written by hand.
//
// Deliberately a file an admin edits, not something generated from commits:
// a commit log says what changed in the code, a changelog says what changed
// for the person using the site, and only a person can tell the difference.
//
// To publish an update: add an entry to the TOP of the list, rebuild, deploy.
// Keep entries in user language ("you can now…"), one entry per release-worth
// of changes, newest first. `tag` is a short chip next to the date: 'new',
// 'improved', or 'fixed' reads best, and 'major' marks a big release.
//
// A big release can group its points under headings: give it `sections`
// ([{ title, points }]) instead of, or after, `points`.
// ---------------------------------------------------------------------------

export const CHANGELOG = Object.freeze([
  {
    date: '2026-12-07',
    title: 'Major update: 3D that looks and sounds like CS2, one player\'s kills, and a new look',
    tag: 'major',
    sections: [
      {
        title: 'Watch one player\'s kills or deaths',
        points: [
          'Every match in Demo Manager has a skull button. Pick a player, then Kills or Deaths, and the match opens playing only those moments: from 4 seconds before the first kill of a run to 3 seconds after the last, then straight on to the next one.',
          'Rounds where it never happened are hidden from the round list, and J and K skip over them. The parts that play are marked on the timeline.',
          'In 3D, every moment starts on that player\'s view.',
          'The same skull is in the viewer\'s tools, so you can change the player or swap kills for deaths without leaving the match. Pick the same player again, or All rounds, to get the whole match back.',
          'The buttons on each match sit closer together to make room for it.'
        ]
      },
      {
        title: '3D that looks like the game',
        points: [
          'Every map was rebuilt from CS2\'s own materials: the colours, ground that blends from one surface into the next, metal that shines, plants that glow when the sun is behind them, and reflections that match the light around them.',
          'The sun casts shadows again. They had stopped being drawn.',
          'Smokes are real 3D clouds: they unfold when they pop, are lit by the sun on one side and shaded on the other, and thin out before they fade. With anti-aliasing on, they are still the flat kind.',
          'Players fall as ragdolls and keep the speed they died with, and hits show CS2\'s own blood.',
          'In first person, a scoped player shows the scope and the zoom of their weapon.',
          'Water is see-through with anti-aliasing on as well. It used to turn a flat green.',
          'A bright sky no longer leaves a glowing outline around everything in front of it, and fire no longer turns into a white wall.',
          'The gun in first person no longer shakes while the player runs.',
          'Map Practice gets the same look.'
        ]
      },
      {
        title: 'Sound in 3D',
        points: [
          'The 3D view plays the game\'s own sounds, taken from CS2: every gun, footsteps, grenades bouncing, jumps, landings, throws and drawing a weapon.',
          'Sounds come from where they happen: louder up close, duller far away and muffled through walls. Each player\'s footsteps keep their own rhythm.',
          'The speaker button sets the volume, and N turns sound on or off. Dragging the timeline plays it quietly.',
          'The settings have an Audio tab with a master volume and separate volumes for the aim trainer and 3D replays.'
        ]
      },
      {
        title: 'Faster 3D',
        points: [
          'The biggest maps load about twice as fast. Cache went from about 19 seconds to 9.',
          'Inferno no longer freezes after it loads, and nothing stutters when the loading screen lifts: the map is ready before it shows.',
          'Walking is as smooth as flying on screens faster than 60 Hz.',
          'If 3D cannot load, it now says which step failed and the likely cause, with Try again and Copy details. A load that stops moving for 45 seconds says so too.'
        ]
      },
      {
        title: '3D controls and settings',
        points: [
          'The controls under the map are two groups of round buttons, each with its key printed faintly on it: rewind, play, forward and speed, then the pencil, camera, keypresses, aim analysis, flat view, x-ray, sidebars and volume.',
          'Hold [ to watch at 0.25x and ] for 8x, or hold the buttons beside rewind and forward. Let go and it goes back to normal speed.',
          'The gear in the bottom right holds the 3D settings: View (camera and resolution), Video (anti-aliasing, texture quality, brightness and an FPS cap), Crosshair, Viewmodel, Aim analysis and Keys.',
          'Every key in the viewer can be changed on the Keys page. Click an action and press the new key; if another action had that key, the two swap.',
          'The mouse wheel zooms towards the pointer in first person, and dragging with the middle button moves around while zoomed in. In third person it moves the camera closer, and in the free camera it changes the field of view. It no longer switches cameras: use the camera button or Y.',
          'In the free camera, hold the right mouse button to look around and move with W, A, S and D.',
          'The pencil draws in 3D, and what you draw stays on its spot in the map when the camera moves. Drag with the right button to erase.',
          'Flat view (U) shows the map in plain colours without textures, so the players stand out.',
          'Aim analysis (I) runs the aim trainer\'s own analysis on the player you watch: the optimal path, flick adjustments, trajectory, tension, click timing, flick speed and flick accuracy. It is part of the plans with advanced analytics.',
          'X-ray is on when the 3D view opens.'
        ]
      },
      {
        title: 'Demos, Database and links',
        points: [
          'A new buy, Hero: one or two players with an AWP, AK or M4 and everyone else on pistols. It is in the buy filters, and demos you upload from now on are sorted into it.',
          'Dominance is spread out: a typical win reads about 50, and 90 or more is the top 1% of wins. Before, four wins in ten read 90 or more, so a high number said little.',
          'The Database has Advanced Filters: with one map picked, count only what players did in the map positions you choose, in a rectangle or shape you draw, or in a window of the round clock.',
          'The Database can show several maps at once.',
          'Links to a round are short, and can open a whole match: aim4.io/demos?r= opens one round and d= the whole match from that round. Old links still open.',
          'Settings follow you everywhere: a change on any page, or in another open tab, applies to every page, and the newest change wins when you sign in on another device.'
        ]
      },
      {
        title: 'A new look',
        points: [
          'The whole site has a new design: the Inter font, a new set of rounder icons, and filters without boxes around them. A filter that is set turns its icon red.',
          'Map menus show each map\'s logo and how many rounds it has, with empty maps dimmed. Picked rows are tinted instead of ticked.',
          'Map Practice shows the seven maps as tall columns; the one under the pointer opens up with Play.',
          'The Stratbook shows one map at a time, picked from the map logos at the top.',
          'On the Drawing Board, grenades move like players, a selected player turns with the handle on its ring, and typing gives whatever is selected a label. Right click erases, Ctrl+Z undoes and Ctrl+Shift+Z redoes.',
          'The 2D Strategy Creator has been retired; its old links go to Team.',
          'An address that does not exist shows a Page not found page instead of opening the aim trainer.'
        ]
      },
      {
        title: 'Fixes',
        points: [
          'Demos from the newest CS2 updates failed with "No completed rounds". They parse again, with a new demo parser that falls back to the old one when it has to.',
          'Real pistol rounds were often flagged as missing (a smoke in someone\'s hand was enough), which moved the pistol to round 2. Fixed for demos uploaded from now on.',
          'Tournament demos that start recording as round 1 goes live lost round 1. It is kept now, for demos uploaded from now on.',
          'A demo could stay on Parsing for half a minute after it was done. It shows as ready straight away.',
          'The 3D view failed to load on maps with water (Ancient, Anubis, Inferno and Nuke) with anti-aliasing on.'
        ]
      }
    ]
  },
  {
    date: '2026-11-02',
    title: 'Visual notes: one moment from as many perspectives as you want',
    tag: 'new',
    points: [
      'Saved GIFs are now Visual Notes. A note can hold several perspectives of the same part of a round: any players in first or third person, the 2D map, an overview, a camera you fly to any spot, and where each grenade lands, in 3D or 2D.',
      'Pick as many as you want when you create a note, or add more to an existing one from Bookmarks. Each has a tab, and All plays them side by side. The share page has the same tabs.',
      'In the 2D view, hover a player and press Q to mark the start, Q to mark the end, and Q to confirm. It is made in the background and opens in a new tab when it is done.',
      'The timeline now shows what happened as icons: a skull in the colour of the side that lost a player, the grenade thrown in the thrower\'s colour, and the bomb when it is planted. The selected round glows in the colour of whoever won it.',
      'Bookmarks has a Storage tab: how much room is left, and what is using it.',
      'F1 brings the keyboard shortcuts back after you hide them.',
      'What is being made now shows at the top right with your other notifications.',
      'Fixed clips made in the background: the hands and guns were frozen, in the wrong pose, or showed two guns at once.',
      'Fixed players showing up to 18 grenades after passing them around. The sidebar now stops at what a player can carry.',
      'Setpos lines on a note now only list the grenades of the players you picked.'
    ]
  },
  {
    date: '2026-11-02',
    title: 'Sharper GIFs, made in the background, and utility previews in strategies',
    tag: 'new',
    points: [
      'Saved GIFs are now kept as video: a fraction of the size and none of the banding. The GIF is made when you download it or copy its image URL, which can take a moment the first time. Old links keep working.',
      'The share page plays the clip much larger. Its links are now Share and Copy image URL, and the round details show while you hold Alt.',
      'Pick a player for a 3D GIF and it is made in the background: you can stay in 2D and keep watching. The camera stays on that player for the whole clip, even past their death, where it used to jump to their killer.',
      'Add strategy can now make Utility previews: a clip of each player\'s grenades from their own eyes, linked from their note on the words of the grenade. Everyone is included by default; untick a player, or use the gear beside their name to drop a clip or move its part of the round.',
      'The radar now shows the grenade a player is holding beside them for every grenade. Smokes, HEs, incendiaries and decoys never showed before.'
    ]
  },
  {
    date: '2026-10-31',
    title: '3D viewer: playback keeps playing, the viewer closes again',
    tag: 'fixed',
    points: [
      'Going back to 2D while a map was still loading left the loading screen over the radar and the play button, so the demo looked like it would not play. The screen now goes with the 3D view, the map keeps loading behind the radar, and play stays reachable the whole time.',
      'Pressing Esc or Back after using 3D could leave the viewer stuck on screen, frozen, with play doing nothing. It now closes every time, and frees the map from memory and from the graphics card, so watching several demos in a row no longer slows down.',
      'Opening 3D no longer freezes playback for a couple of seconds just after the map appears: the players are made ready behind the loading screen.',
      'Rounds no longer freeze for up to a second the first time you enter them, in 2D or 3D. The map control chart fills in a moment later instead.',
      'A playing demo no longer asks the server for the same map data about a hundred times a second until it arrives, which held up everything else loading at the time.',
      'Smokes, fires and flashes no longer go missing in 3D when you enter a round before its data has loaded. A selection of rounds from different maps now shows each round on its own 3D map.',
      'If the graphics card resets, the viewer goes back to 2D and says so, and the 3D button rebuilds the view. A press of Space held a moment too long no longer flips between play and pause, and the keypress overlay no longer stays on screen after you go back to 2D.'
    ]
  },
  {
    date: '2026-10-30',
    title: 'Database: average round dominance',
    tag: 'new',
    points: [
      'The Database has two new columns, for players and for teams. Dom is the average dominance over every round, with a lost round counting as 0. Dom W is the average over the rounds won: how clean the wins were, whatever the win rate.',
      'They follow every Database filter, so you can compare a team\'s dominance on one map, on one side or against one kind of buy, and aim4 eye can read them too.'
    ]
  },
  {
    date: '2026-10-30',
    title: 'aim4 eye: find rounds by anything, notes that read like a coach wrote them',
    tag: 'new',
    points: [
      'aim4 eye can find rounds in one step by anything you ask for: buys on both sides, the enemy and their world rank, who won, dominance, how it went in players alive, the first kill, the plant, how it ended, the kind of hit and where players stood. Each round it finds comes with a line on what that side did.',
      'Notes it writes on rounds are now one line that names the call, like "Full 5B execute from Tunnels: smoke Doors, molotov Window". It leaves out kills and results, and it can note only the rounds that have no note yet.',
      'Notes on a whole playlist are much faster: it reads each round on its own instead of every round the team played on that map. It also no longer says notes are written when they are not.'
    ]
  },
  {
    date: '2026-10-30',
    title: 'Dominance fixed: lost rounds no longer read as clean',
    tag: 'fixed',
    points: [
      'A round a side lost now reads 0. Before, dominance only counted what a side gave up, so a team that lost an eco it never had a chance in could read 98, and about one round in eight in the 90 to 100 range was a loss.',
      'A kill traded straight away no longer counts as a drop. Before, the same trade cost about 25 points or nothing, depending on the exact moment it was read at.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Saved GIFs: page link and image link',
    tag: 'improved',
    points: [
      'Every saved GIF now has two links. Page link opens a page with the GIF, its title and its description, where every setpos is a link that copies itself. Image link is the GIF file itself, which plays wherever you paste it, as Copy link did before.',
      'Both are in the GIF\'s panel in Bookmarks (the red button is split in two), in the ... menu on every GIF on the wall, under a GIF you just made in the viewer, on GIFs aim4 eye shows in the chat, and on the share page itself.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Demo Manager: Dominance and Winner side fixed, clearer result filters',
    tag: 'fixed',
    points: [
      'T won and CT won now filter straight away. Every demo already records which side won each round, so the filter reads that instead of downloading every round first. Before, the list kept showing every round, under an unchanged count, until those downloads finished, which on a large library took minutes. Side with a team picked works the same way.',
      'While a filter that does need each round\'s data is working (Opening, Decided, round types), the list waits and counts the rounds it has read instead of showing every round.',
      'The Dominance filter no longer shows every round when the server cannot read dominance. Before, a failed read let every round through, so every setting looked the same. Now the list stays empty and says why.',
      'While dominance is being read, the list waits instead of showing every round first.',
      'Dominance is a slider with two handles instead of a dropdown, so you can ask for a range: 90 to 100 for clean wins, 0 to 40 for rounds that were nearly thrown. It stays grey until you move a handle.',
      'Round winner and Winner side are switches instead of dropdowns: Won / Lost for the team you picked, and T won / CT won. Click the lit one again to turn it off.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'GIFs: setpos for every grenade',
    tag: 'new',
    points: [
      'The 3D GIF creator has an Automatically append setpos switch next to Round clock. It adds a line to the description for every grenade thrown in the part of the round, for example "01:43 dex Flash <setpos ...; setang ... 0>", and Bookmarks and the share page show each one as a link that copies the setpos.',
      'The position and aim are read the tick before the grenade leaves the thrower\'s hand, so pasting the setpos stands you on the lineup, looking where they aimed.',
      'The line under the GIF settings counts the grenades the switch will add, and the switch remembers being on.',
      'Descriptions can now be up to 4000 characters long, room for your own text and a setpos for every grenade of a round.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Dominance in Demo Manager, GIFs on the timeline, new documentation',
    tag: 'improved',
    points: [
      'Demo Manager has a Dominance filter, next to Round winner and Winner side. Pick 50+, 60+, 70+, 80+, 90+ or 100 to keep only the rounds a side won without giving much away. 100 means its win chance never dropped once; 90 means it gave up 10 points of win chance in total on the way.',
      'Dominance reads the team you picked. With no team picked it reads the side in the Side filter, and with neither it reads the side that won. Combine it with a team, a map and a side to find a team\'s cleanest rounds in one step.',
      'Every round in the list shows its dominance next to its marks while the filter is on. The first time you filter a large library it reads every round once; after that the same filter is instant.',
      'The GIF creator\'s part of the round is now tied to the round\'s own timeline, both ways. Drag either end of the part and the round jumps to that moment, so you see exactly where the GIF starts and stops. Drag the round\'s timeline, or skip back and forward, and the part moves with it and keeps its length.',
      'A white line on the GIF slider shows where the round is right now. A part that starts in the buy time stays in the buy time instead of skipping ahead to the round going live.',
      'GIFs bigger than Bookmarks keep (40 MB) no longer fail to save. The full GIF still downloads, and a smaller copy that fits is made in the background and saved to Bookmarks. The creator says how big each one is, and the size, resolution and FPS of the copy it saved.',
      'Long 3D GIFs at full quality no longer end with "Failed to fetch". When a smaller copy cannot be made in your browser, the creator says why and what to lower: the quality, the FPS or the length.',
      'Saved GIFs and saving a GIF now say plainly when the aim4 server you are on is older than the page, instead of "Not found". In the desktop app, closing and opening it again starts its newest server.',
      'The documentation is rewritten from top to bottom. It covers every part of the site, grouped the same way as the sidebar: your demos, watching rounds, stats and scouting, aim4 eye, team tools, training and your account.',
      'Every section says what the feature is for, what to click and what comes back, and ends with how to use it for the best results. A search field above the section list narrows the page to the sections that mention what you type, and the list follows where you are on the page.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Major update: GIFs, Bookmarks and share links',
    tag: 'new',
    points: [
      'A GIF button in the round viewer turns any part of a round into a GIF. In 2D, drag a box over the part of the radar you want, or keep the whole map. In 3D, follow a player in first or third person, or park the camera where you want it and keep it there.',
      'Pick the part of the round on a slider that shows every kill. GIFs run at 18 FPS in 2D and 24 FPS in 3D by default, and quality goes from 1 to 3: 2D starts at half the resolution on screen and 3D at three quarters, up to full resolution at 3. The round clock is stamped in the corner, unless you switch it off.',
      'Give a GIF a title and a description. Anything you write between < and > becomes a link that copies itself, so <setpos 123 456 78; setang 0 90 0> in a description copies that setpos with one click.',
      'A finished GIF downloads straight away and is saved to Bookmarks with what it shows: the map, the round, both teams with their side and buy, and who won.',
      'Demo Playlists is now Bookmarks, below Performance in the sidebar, with two tabs in the top right. Playlists can be searched by name. Saved GIFs is an image wall you can search and filter by 2D or 3D, map, team, side, buy and the side that won.',
      'Click a GIF to open it next to the rest of the wall: the GIF on the left, and on the right a Copy link button, the title, the description and everything the GIF was saved with.',
      'The link is the GIF itself on aim4.io (aim4.io/g/...gif), so it plays wherever you paste it: Discord, Slack, a forum. aim4.io/g/... without the .gif opens a page with the title, the description and its copy links, for anyone with the link.',
      'aim4 eye can make GIFs for you in the chat, saved to your Bookmarks. The antistrat summary can add GIF highlights at the end of a document: executes, opening kills and retakes from the rounds the sheet was written from.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Similar Rounds, and what a play was worth',
    tag: 'new',
    points: [
      'A Similar rounds button in the desktop app\'s viewer finds every round on the map that went through the same situation as the one on screen, at the same moment on the clock. Players are matched by how they moved over the last ten seconds and what they carry, and utility by where the same kind landed over the last thirty. Ask about T, CT or both.',
      'Draw on the map to ask your own question: a line with the T or CT pen is a path someone walked, a dot is a spot someone stood on.',
      'Rounds are only compared with rounds of the same buy. Each result shows its dominance, how little win chance that side gave up on the way, and you can filter by it, by won or lost, and to the closest few. A result opens at the same moment in a new tab.',
      'The scan runs on your own PC\'s cores inside the desktop app, and a second scan of the same map reuses what the first one read.',
      'The desktop app learns what is default on each map from your library and reads every round as plays: for T a default, execute, split, rush or contact hit (with fakes), lurk, rotation, post-plant or save; for CT a setup, stack, push, rotation, retake or save. Each play says how usual it is and what it did to the win chance.',
      'Any play can be judged against similar rounds: what other teams chose from the same spot and how each choice went, whether this one went better or worse than the others who chose the same, and which grenades and timings went with winning. The verdict is split into the choice and how it was carried out.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'aim4 eye: playlists, round notes, plays',
    tag: 'improved',
    points: [
      'Ask the eye to make, change or delete a playlist, or to pick rounds for you: for example eight pistol rounds on Ancient that the T side won without ever being two players down.',
      'It writes a short coach\'s note on each round of a playlist, where the round viewer shows it, and can brief you on several rounds at once.',
      'Reviewing a document now edits the points and sections in place and keeps its links, tables and layout.',
      'In the desktop app the eye reads rounds as plays and judges them against similar rounds, guessing first and then checking itself.',
      'Ctrl+Enter queues a follow-up while an answer is still being written. The 27B model writes about twice as fast on the same PC, and two chats at once no longer run each other out of room.',
      'The eye decides once and follows what you asked, instead of reasoning in circles. Admins: a Bad grade with a note is remembered from the eye\'s next answer on.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Strategies from rounds, written like a coach',
    tag: 'new',
    points: [
      'Add strategy in the viewer writes one note per player the way a coach writes a stratbook: the buy in stratbook shorthand (K, SFF, SF+P250), where they go, what they throw and who they trade. With aim4 eye running, the eye writes the notes from what the round actually shows.',
      'It runs in the background with a small badge in the corner, and tells you when the strategy is saved. The strategy keeps a link to the round it came from.',
      'Setpos in notes writes each grenade as its setpos and setang instead of a link, for teams that keep their book in a sheet.',
      'The Stratbook Editor can copy one map or the whole book, and My Strategies can copy everything, as rows that paste straight into a spreadsheet.'
    ]
  },
  {
    date: '2026-10-24',
    title: 'Desktop app, 3D maps and fixes',
    tag: 'improved',
    points: [
      'The desktop app carries its own server, so it works offline on any PC with the demos stored on it, and goes back to your aim4.io library when it is online.',
      'Tabs are a desktop app feature. In a browser the address bar now shows the page you are actually on.',
      'Links copied or saved in the desktop app point at aim4.io instead of your own PC, including team invites, shared documents and strategies saved to the stratbook.',
      'Demo Manager can filter rounds by the side that won, read from each round\'s recorded result.',
      'The 3D maps light surfaces from the direction the light really comes from, so wall and floor detail shows in the shade too. Maps open faster.',
      'Fixed: icons and the logo sometimes showed as empty squares. Notes you save now show in the viewer straight away.'
    ]
  },
  {
    date: '2026-10-18',
    title: 'aim4 eye: longer chats, kinds of hit, player habits',
    tag: 'new',
    points: [
      'aim4 eye now runs Qwen3.8 27B as its large model. Long chats no longer run out of room: older questions are summarised on their own, and the eye can still look any of them up.',
      'The eye tells an execute from a split by where the players came from, and finds the best rounds of each kind for any team.',
      'Player notes describe how each player plays: where he starts, early fights, trades, utility timing, rotations and lurks, with what to do against him.',
      'The desktop app keeps working offline with the last account that signed in and the demos on your PC. Demos added offline are uploaded when the connection is back.',
      'Admins can publish desktop app builds from the admin page, which is what the download buttons serve.'
    ]
  },
  {
    date: '2026-08-31',
    title: 'See which keys a player is holding',
    tag: 'new',
    points: [
      'A new button in the 3D viewer shows the keys of the player you are watching: W, A, S, D, Ctrl, Shift, Space and both mouse buttons, lit red while they are down. It appears in 3D only, and hides in free roam, where you are nobody.',
      'A demo does not record keypresses. Crouch, walk, scope, jumps and shots come straight from what it does store, and the movement keys are worked back out of the motion using the same equations CS2 uses to turn a key into speed. Counter-strafing shows the key that is braking, not the direction the player is still sliding.',
      'Scored against the game movement code with known inputs: the movement keys are right 95.7% of the time counting every single tick, and 98.1% while a key is being held. Some inputs leave no trace at all, such as holding a direction through a jump without turning, and those are carried from before the jump rather than guessed at.',
      'Included with every subscription.'
    ]
  },
  {
    date: '2026-08-31',
    title: 'Routines, adaptive difficulty, and a coach',
    tag: 'new',
    points: [
      'A Routines page that builds a training playlist for you. Tell it how long you have, and Find routine picks the modes that cover the mechanics you are worst at, measured from your own runs. You can also build one by hand, and anything you save is already in the trainer under Playlists.',
      'Adaptive is a third way to play every gamemode, next to Training and Competitive. It uses competitive rules at your level: target size, speed and tracking duration shift slightly with how you performed, and each mode keeps its own rating starting at 1000. Adjustments are 10 to 50 points a run, so the targets never become a different game.',
      'Leaderboards are split into Standard and Adaptive, so a normalized run is never ranked against a tuned one.',
      'When a mechanic you are training scores worse than your last run on the same mode, the post-game screen says so and gives you something to do about it, with a graph of that category over time.',
      'An activity calendar on the Routines and Performance pages, with a grid for training and a separate one for demos. Hovering a day tells you what you did on it. It is public on every account.'
    ]
  },
  {
    date: '2026-08-31',
    title: 'Aim ratings on a real curve, and CS-exact sensitivity',
    tag: 'improved',
    points: [
      'Aim ratings are recalibrated against the library instead of against fixed guesses. 1.00 is now the average of everyone measured, 2.00 the top 3%, and 0.10 the bottom 3%, on a bell curve. Component scores follow the same shape at 50, 100 and 0. The averages recompute themselves as the library grows.',
      'The Database and a player profile now agree. The Database was serving an older outcome-only rating for players whose motion had since been measured.',
      'Speed and Tension are no longer dropped from demos that every other category could score. They needed more samples than a normal match provides.',
      'The aim trainer now turns exactly as CS2 does, from the game movement code rather than an approximation. Your existing sensitivity was converted rather than reinterpreted, so the number in the settings box has changed but your aim has not. 800 CPI at 1.0 is 51.95 cm for a full turn, as it is in game.',
      'Time spent in the Timeline and Analyzer counts toward your activity. It only counts while the tab is in front and you are actually doing something.'
    ]
  },
  {
    date: '2026-08-31',
    title: 'A cleaner trainer, and a tidier performance page',
    tag: 'improved',
    points: [
      'The in-run HUD is one strip with icons instead of six labelled boxes, and the end-of-run stats now match it. Pausing gives you Resume with Restart and Quit on one row.',
      'The Play page and the in-game gamemode list read the same way: icon, name, then the launch buttons flush against each other. Tag pills and mode counts are gone, and Adaptive is on the website too, showing your level for a mode once it has moved off 1000.',
      'The Routines page uses proper switches for mechanics and icons for row actions, with the duplicate headings and captions removed.',
      'On the Aim chapter, the explanation of what a number means and what average is has moved onto hover, so the table is a table. A category still short of samples keeps its count on screen, because that is something to act on.',
      'The activity calendars sit under the Aim tables rather than across the whole page, and scale to whatever width they are given instead of wrapping into a tall stack.'
    ]
  },
  {
    date: '2026-08-30',
    title: 'Affiliate codes, bigger libraries, faster uploads',
    tag: 'new',
    points: [
      'Account has an Affiliate tab. Share your code, and you earn 20% of what anyone who signs up with it pays, on their first payment and every renewal after it. The tab shows what is pending, what is approved and what has been paid. Commission is worked out on what actually reaches us after payment fees, and is held for 30 days before it becomes payable, in case of a refund.',
      'Paid demo limits are four times larger. Solo Lite holds 100 demos, Solo Premium 300, Team Tier 3 holds 400, and Solo Elite, Team Tier 2 and Team Tier 1 are unlimited.',
      'Uploading a batch no longer means waiting for the whole batch. Each demo starts parsing the moment it finishes uploading, while the rest are still on their way, and when several people upload at once everyone gets a turn instead of the largest drop taking the queue.'
    ]
  },
  {
    date: '2026-08-30',
    title: 'Rename one demo, name the rest',
    tag: 'improved',
    points: [
      'When you give a demo a real team name, other unnamed demos that share that lineup get the same name. Public matches still sitting under a player name are included. A side that already has a proper name is left alone.',
      'The page tells you how many other demos came with it. Saving the same names again does not run another sweep.'
    ]
  },
  {
    date: '2026-08-30',
    title: 'Fair use, legal pages, and a steadier viewer',
    tag: 'new',
    points: [
      'Your account is for one player. A sign-in from a different country on a different device of the same kind, within six hours of the last one, is flagged: an iPhone and then another iPhone. A phone and then your PC is not, and the same device never is.',
      'The first flag is a warning with a 60 second wait before you carry on. A second puts the account on probation, which drops it to the free tier until you show the sign-ins were yours. Your subscription keeps running and is not cancelled.',
      'Probation lists your last few sign-ins with the country and device for each, so you can see what was matched. A VPN can trip this, because it changes the country your connection appears to come from. Open a ticket from the contact page and it gets lifted.',
      'New Terms of Service and Privacy pages, linked in the footer: what is stored, how long it is kept, who processes it, and your responsibility for consent when you upload voice recordings. The documentation page now has a section for every page on the site.',
      'Uploads no longer stall while the background ingest is running, and two upload tabs no longer fight each other. Large bulk drops finish instead of failing part way through.',
      'Loading the database, opening demos, anti-strat and the Pattern Finder no longer slow the site down for everyone else while they run.',
      'In the 2D timeline, a round you have opened once switches back instantly. The map also sits clear of the score bar instead of running under it.',
      'The 3D viewer holds the right weapon, utility included, and draws thrown grenades as real models instead of coloured circles. Outlines and names disappear when you turn away from a player, bodies keep animating after a round change, and switching player while paused draws the hands as well as the gun.',
      'The 3D scoreboard uses T red and CT blue, with one square per player and the player you are watching marked. In the POV view their name sits above the playback buttons.',
      'In aim training modes where you click static targets with a pistol, there is no spray pattern and no ammo to run out of.'
    ]
  },
  {
    date: '2026-08-28',
    title: 'Six plans, player scout, and team comms',
    tag: 'new',
    points: [
      'Plans are now two matching ladders. Solo Lite, Solo Premium and Solo Elite are for one player. Team Tier 3, Tier 2 and Tier 1 are the same three steps plus the team toolkit: stratbook, documents, roles, utility archive, team playlists, communication and anti-strat.',
      'The expensive tools are metered by the day instead of being switched off. The entry tiers get one anti-strat, one auto coach and one win-model run a day, the middle tiers three, and the top tiers as many as you want. On a team plan that allowance belongs to the roster, not to each seat.',
      'Pay for 3, 6 or 12 months and the price drops, by more on the higher tiers. Twelve months is 20% off for everyone and up to 28% off on Team Tier 1.',
      'Performance Overview is now open to everyone, signed in or not. Maps and Guns need any paid plan, as does Map Practice.',
      'Pattern Finder has a Players chapter. You can now pick one player on one map, choose the sections, and save a T and CT report into the team Documents tab. Opening Teams or Players is free. Analyze is what spends a daily anti-strat use.',
      'Team Communication is its own page. You can download the TeamSpeak recorder, link each voice to a roster player, and see who talks when across freeze time and the round, filtered by map, side, result and buy.',
      'The Database now shows expected rating (xRtg), overperformance (xRtg%) and true rating (True) after Rating. A Columns button lets you hide metrics you do not need. The choice saves to your account, and hidden columns are not downloaded.',
      'Demo Manager still opens on a first page with Load more when nothing is filtered. Any filter loads the full matching set instead, with no Load more. List rows no longer show who uploaded the demo. With one team selected, that team always sits on the left and the score flips with it.',
      'If you upload a demo that is already in the library, that file is cancelled after it parses. The status line names the file and the match already stored. Other files in the same drop keep uploading. Archives and multi-file drops can no longer take an account past its upload cap.',
      'On the timeline, a CT/T colored swap icon sits on the divider between halves, including overtime side switches.'
    ]
  },
  {
    date: '2026-08-27',
    title: 'Accounts, tips, and the road to subscriptions',
    tag: 'new',
    points: [
      'Create an account with just a username and password. Link Google or Steam later to upload demos; everything else works right away.',
      'Link your Steam account from Account → Connections, verified through Steam sign-in.',
      'The 3D loading screen now shows the map you are about to enter, with rotating tips on things the site can do.',
      'The Subscription page has real plan cards with monthly and yearly pricing. Payments open soon; prices are final.',
      'New: this changelog, a documentation page, and a contact page where you can reach the admin directly.'
    ]
  },
  {
    date: '2026-08-27',
    title: 'Voice comms in the viewer',
    tag: 'new',
    points: [
      'Attach recorded TeamSpeak comms to any demo with the mic button in the viewer. Captions appear over the player who spoke, synced to the round clock.',
      'The aim4 comms recorder is one small program: record your channel, say "record, three, two, one" in round 1 freeze time, and the file syncs itself.',
      'Comms files pack a whole map of voice into about 2 MB and count toward your storage like everything else.'
    ]
  },
  {
    date: '2026-08-15',
    title: 'Practice like it is the real game',
    tag: 'improved',
    points: [
      'All seven competitive maps are walkable in your browser, deathmatch bots included.',
      'Wallbangs use CS2 penetration values, surface by surface.',
      'The doors gamemode holds dust2 mid doors against real pro CT rounds.',
      'Grenade practice and map practice now share one thrower and one movement core, so a lineup that works in one works in the other.'
    ]
  },
  {
    date: '2026-08-01',
    title: 'A faster library',
    tag: 'improved',
    points: [
      'Stats pages read from a hot store: the database, charts, and player pages paint without waiting on a library scan.',
      'Team names are unified across rosters and filenames, and renames update everything at once.',
      'Round links open the exact moment: share a round, not a match.'
    ]
  }
]);
