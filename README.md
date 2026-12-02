# ualberta-map

A simple map for finding buildings, rooms, and routes around the University of Alberta campus.

## Features

- Search for campus locations
- Plan outdoor and indoor routes
- View entrances and staircases
- Explore the Students' Union Building by floor, plus Level 1 of the Computing Science Centre and University Commons
- Switch to a tilted 3D view of real campus building models, with routes, markers and building selection (floor plans stay in 2D)

## Development

The frontend is TypeScript in `MapApp/client/`, compiled into the served modules
in `MapApp/wwwroot/` (no bundler; Leaflet stays a global loaded by `index.html`):

```sh
npm install
npm run build   # tsc -p MapApp/tsconfig.json → MapApp/wwwroot
npm test        # build, then node --test RoutingChecks/*.test.mjs
```

`dotnet build MapApp/MapApp.csproj` runs the client build automatically
(when `node_modules` exists); pass `-p:SkipClientBuild=true` to skip it.

### 3D buildings

`MapApp/wwwroot/3d/campus-buildings.json` is generated from the City of Edmonton
3D Buildings FileGDB, matched to the campus outlines in `map.geojson`:

```sh
python3 tools/build-3d.py [--gdb ~/Downloads/3dBuildings.gdb] [--report]
```

It needs GDAL's Python bindings, numpy and shapely; without them it re-runs
itself with the Python bundled in `/Applications/QGIS*.app`.
