# Atlas 3D — Real Human Anatomy

Built from the supplied `atlas3d-real-model-viewer-v2` React + Three.js viewer, now bundled with real segmented anatomical meshes.

## Data

- 2,821 structures across skeletal, joints/ligaments, muscular, cardiovascular, nervous, lymphatic, and visceral systems.
- Models: `models/*.glb` (Draco-compressed segmented meshes).
- Structure metadata: `data/structures.json` (names, Latin names, regions, definitions, bounding boxes).
- Provenance and licences: see `NOTICE.md`.

## Features

- Full-body Anterior / Posterior / Lateral views.
- System layer toggles, peel-layer dissection with undo/restore.
- Click any bone, muscle, nerve, vessel or organ to inspect it.
- Search all 2,821 structures; isolate, dissect away, focus camera.
- Import your own segmented GLB/GLTF model.

## Known missing assets

- No separate realistic skin mesh in this dataset.
- No separate female full-body model in this dataset.
- Kidney organ and inner-ear meshes removed for non-commercial licence reasons.

Missing anatomy is reported, never replaced with fabricated geometry.
