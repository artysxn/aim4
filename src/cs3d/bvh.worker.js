// Build a map's collision BVH off the main thread (mapLoader.js _loadPhys).
// Inferno's took 0.8 s there, a freeze early in every load. The tree comes
// back serialized; the main thread attaches it to its own copy of the geometry.

import { BufferGeometry, BufferAttribute } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

self.onmessage = (e) => {
  const { id, position, index, options } = e.data || {};
  try {
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(position, 3));
    if (index) geo.setIndex(new BufferAttribute(index, 1));
    const data = MeshBVH.serialize(new MeshBVH(geo, options), { cloneBuffers: false });
    // An indirect build leaves the index as it came, and the main thread has it.
    if (options?.indirect) data.index = null;
    const transfer = data.roots.slice();
    if (data.indirectBuffer) transfer.push(data.indirectBuffer.buffer);
    self.postMessage({ id, ok: true, data }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err || 'BVH build failed') });
  }
};
