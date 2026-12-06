# Atlas 3D Real Anatomy

Web 3D human anatomy atlas using real segmented anatomical meshes, not primitive substitute geometry.

## Data

- 2,821 structures across skeletal, joints/ligaments, muscular, cardiovascular, nervous, lymphatic, and visceral systems.
- Models: `models/skeletal.glb`, `models/muscular.glb`, `models/cardiovascular.glb`, `models/nervous.glb`, `models/visceral.glb`, `models/lymphatic.glb`, `models/joints.glb`.
- Structure metadata: `data/structures.json`.
- Provenance and licences: see `NOTICE.md` and the in-app About screen.

## Working features

- Full-body orbit view with Anterior, Posterior, and Lateral preset buttons.
- System layers, layer peel, fascia toggle, dissection mode, undo/restore.
- Search and browse by system/region.
- Individual structure selection, study-alone, isolate, focus camera.
- Organ groups and inside view for supported organs.
- Muscle attachment data where available in the dataset.

## Known missing assets

- No separate realistic skin mesh is bundled in this dataset; dissection begins from fascia/muscle layers.
- No separate female full-body model is bundled in this dataset.
- Kidney organ and inner-ear meshes were removed for non-commercial licence reasons; related vessels/ossicles remain where licensed.

These gaps are reported, not replaced with fabricated geometry.
