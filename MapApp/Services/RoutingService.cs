using NetTopologySuite.Features;
using NetTopologySuite.Geometries;
using NetTopologySuite.IO;
using NetTopologySuite.Operation.Distance;

namespace MapApp.Services
{
    public class RoutingService
    {
        // Corners belong to one building even when adjacent footprints share coordinates.
        private sealed record Node(Coordinate Position, Geometry? InteriorOf = null)
        {
            public static implicit operator Node(Coordinate position) => new(position);
        }
        private readonly Dictionary<Node, List<(Node neighbor, double distance, bool indoor, bool walkable)>> _graph = new();
        private readonly List<(Coordinate a, Coordinate b, bool indoor)> _walkways = new();
        private readonly List<Geometry> _buildings = new();
        private readonly List<Geometry> _subBuildings = new();
        private readonly Dictionary<string, Geometry> _locations = new();
        private readonly Dictionary<string, List<Geometry>> _namedBuildings = new();
        private readonly Dictionary<Geometry, List<Node>> _connections = new();
        private readonly Dictionary<Geometry, List<Node>> _interiorCorners = new();
        private readonly Dictionary<Geometry, Geometry> _visibilityAreas = new();
        private const double EdgeSnapTolerance = 0.00001;
        // About 35 m: reach for named buildings that have no mapped entrance.
        private const double NearestWalkwayRange = 0.00035;
        // This penalty also bounds the preferred route to 1.5x the shortest distance.
        private const double OutdoorCostMultiplier = 1.5;
        private const double NonWalkableCostMultiplier = 2.5;
        private static readonly HashSet<string> PedestrianHighways = new(StringComparer.OrdinalIgnoreCase)
        {
            "footway", "path", "pedestrian", "steps", "cycleway"
        };

        public RoutingService() : this("wwwroot/map.geojson", "wwwroot/routing-overrides.geojson") { }

        public RoutingService(string geoJsonPath, string? overridesPath = null)
        {
            var reader = new GeoJsonReader();
            var features = reader.Read<FeatureCollection>(File.ReadAllText(geoJsonPath)).ToList();
            if (overridesPath != null)
            {
                // Keep local topology corrections separate from the imported map. Replacing
                // a way lets us add a junction without joining grade-separated crossings.
                foreach (var feature in reader.Read<FeatureCollection>(File.ReadAllText(overridesPath)))
                {
                    var id = Tag(feature, "@id");
                    if (id != null) features.RemoveAll(existing => Tag(existing, "@id") == id);
                    features.Add(feature);
                }
            }
            var pedestrian = new HashSet<Coordinate>();
            var indoor = new HashSet<Coordinate>();
            var entrances = new List<Coordinate>();
            foreach (var feature in features)
            {
                var geometry = feature.Geometry;
                var name = Tag(feature, "name");
                if (geometry is Polygon or MultiPolygon && Tag(feature, "building") != null)
                {
                    _buildings.Add(geometry);
                    if (name == "Students' Union Building") _subBuildings.Add(geometry);
                    if (name != null)
                    {
                        // Duplicate names are separate footprints; the largest is the search result.
                        if (!_namedBuildings.TryAdd(name, [geometry])) _namedBuildings[name].Add(geometry);
                        if (!_locations.TryGetValue(name, out var known) || geometry.Area > known.Area)
                            _locations[name] = geometry;
                    }
                }
                if (geometry is Point point && Tag(feature, "entrance") is string entrance
                    && entrance is not ("no" or "emergency" or "exit"))
                {
                    entrances.Add(point.Coordinate);
                    if (name != null) _locations.TryAdd(name, geometry);
                }
                if (geometry is not LineString line) continue;

                var walkable = PedestrianHighways.Contains(Tag(feature, "highway") ?? "")
                    || Tag(feature, "indoor") == "corridor";
                var covered = Tag(feature, "indoor") is "yes" or "corridor"
                    || Tag(feature, "bridge") is "yes" or "pedestrian"
                    || Tag(feature, "man_made") == "bridge"
                    || Tag(feature, "tunnel") is "yes" or "covered";
                var coords = line.Coordinates;
                for (int i = 0; i < coords.Length - 1; i++)
                {
                    AddEdge(_graph, coords[i], coords[i + 1], walkable && covered, walkable);
                    if (walkable) _walkways.Add((coords[i], coords[i + 1], covered));
                }
                if (walkable) pedestrian.UnionWith(coords);
                if (walkable && covered) indoor.UnionWith(coords);
            }

            foreach (var building in _buildings)
            {
                // Micrometre-scale tolerance handles rounding at projected boundary
                // endpoints, without the metre-scale corner cutting of access snapping.
                _visibilityAreas[building] = building.Buffer(1e-10);
                var area = building.Buffer(EdgeSnapTolerance);
                // Outdoor access must use a mapped door; pedway/indoor connections may
                // land just beyond the footprint. A nearby sidewalk is not an entrance.
                var nodes = pedestrian.Where(c => building.Contains(new Point(c))
                    || (area.Covers(new Point(c)) && (indoor.Contains(c)
                        || entrances.Any(e => e.Distance(c) <= EdgeSnapTolerance)))).Select(c => new Node(c)).ToList();
                _connections[building] = nodes;
                var corners = InteriorCorners(building).Distinct().ToList();
                _interiorCorners[building] = corners;
                var interiorNodes = nodes.Concat(corners).Distinct().ToList();
                foreach (var corner in corners) _graph.TryAdd(corner, []);
                // The source map has pedways and doors but often no interior corridors.
                // Interior corners allow turns around concave walls and courtyards.
                // They are not entrances and must never join another building or sidewalk.
                for (int i = 0; i < interiorNodes.Count; i++)
                    for (int j = i + 1; j < interiorNodes.Count; j++)
                    {
                        if (VisibleInside(building, interiorNodes[i].Position, interiorNodes[j].Position))
                            AddEdge(_graph, interiorNodes[i], interiorNodes[j], indoor: true, walkable: true);
                    }
            }
        }

        private static IEnumerable<Node> InteriorCorners(Geometry building)
        {
            for (int part = 0; part < building.NumGeometries; part++)
            {
                var polygon = (Polygon)building.GetGeometryN(part);
                for (int ringIndex = -1; ringIndex < polygon.NumInteriorRings; ringIndex++)
                {
                    var ring = ringIndex < 0 ? polygon.ExteriorRing : polygon.GetInteriorRingN(ringIndex);
                    var coords = ring.Coordinates;
                    // A hole's walkable side is the opposite of its enclosed side.
                    var interiorOnLeft = NetTopologySuite.Algorithm.Orientation.IsCCW(coords) != (ringIndex >= 0);
                    var side = interiorOnLeft ? 1 : -1;
                    for (int i = 0; i < coords.Length - 1; i++)
                    {
                        var previous = coords[(i + coords.Length - 2) % (coords.Length - 1)];
                        var corner = coords[i];
                        var next = coords[i + 1];
                        if ((int)NetTopologySuite.Algorithm.Orientation.Index(previous, corner, next) != -side) continue;
                        // Use the actual reflex vertex: an inset can lose visibility around
                        // a narrow bend and make a request-local marker invent a shortcut.
                        yield return new Node(corner, building);
                    }
                }
            }
        }

        private static string? Tag(IFeature feature, string key)
            => feature.Attributes?.Exists(key) == true ? feature.Attributes[key]?.ToString() : null;

        private bool VisibleInside(Geometry building, Coordinate a, Coordinate b)
        {
            // A mapped access node may be just outside its footprint. Snap only
            // that endpoint for visibility; buffering the whole footprint lets
            // marker attachments cut corners that the shared graph cannot use.
            Coordinate Snap(Coordinate coordinate)
            {
                var point = new Point(coordinate);
                if (building.Covers(point)) return coordinate;
                var nearest = NetTopologySuite.Operation.Distance.DistanceOp.NearestPoints(building, point)[0];
                return nearest.Distance(coordinate) <= EdgeSnapTolerance ? nearest : coordinate;
            }
            return _visibilityAreas[building].Covers(new LineString([Snap(a), Snap(b)]));
        }

        private static void AddEdge(Dictionary<Node, List<(Node neighbor, double distance, bool indoor, bool walkable)>> graph,
            Node a, Node b, bool indoor = false, bool walkable = true)
        {
            if (!graph.ContainsKey(a)) graph[a] = [];
            if (!graph.ContainsKey(b)) graph[b] = [];
            if (a == b) return;
            // Local equirectangular distance in metres, correcting longitude at campus latitude.
            var dx = (b.Position.X - a.Position.X) * Math.Cos((a.Position.Y + b.Position.Y) * Math.PI / 360);
            var dy = b.Position.Y - a.Position.Y;
            var distance = Math.Sqrt(dx * dx + dy * dy) * Math.PI / 180 * 6371000;
            graph[a].Add((b, distance, indoor, walkable));
            graph[b].Add((a, distance, indoor, walkable));
        }

        // A named request may span several footprints (e.g. a MultiPolygon campus building).
        private List<Geometry> BuildingsAt(Coordinate point, string? name)
        {
            if (name != null && _namedBuildings.TryGetValue(name, out var named)) return named;
            var building = _buildings.FirstOrDefault(b => b.Covers(new Point(point)));
            return building == null ? [] : [building];
        }

        private HashSet<Geometry> AvoidedBuildings(bool avoidSub, string? avoidBuildings)
        {
            var avoided = avoidSub ? _subBuildings.ToHashSet() : [];
            foreach (var name in (avoidBuildings ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
                if (_namedBuildings.TryGetValue(name, out var footprints)) avoided.UnionWith(footprints);
            return avoided;
        }

        private Dictionary<Node, double> Attach(Coordinate point, List<Geometry> buildings, bool named,
            Dictionary<Node, List<(Node neighbor, double distance, bool indoor, bool walkable)>> graph, out Coordinate? projection)
        {
            projection = null;
            if (buildings.Count > 0 && named)
            {
                var nodes = buildings.SelectMany(b => _connections[b]).Distinct().ToList();
                return nodes.Count > 0 ? nodes.ToDictionary(c => c, _ => 0.0) : AttachNearestWalkway(buildings, graph);
            }
            if (buildings.Count > 0)
            {
                var building = buildings[0];
                var nodes = _connections[building];
                // A pin on an existing route splits that route's edges. Giving it
                // additional visibility links would make a through-route cheaper
                // only after the user inserts a waypoint on it.
                var onEdges = _graph.SelectMany(entry => entry.Value.Select(edge => (from: entry.Key, edge)))
                    .Where(item => item.edge.indoor && graph[item.from].Contains(item.edge)
                        && !point.Equals2D(item.from.Position) && !point.Equals2D(item.edge.neighbor.Position)
                        && new LineSegment(item.from.Position, item.edge.neighbor.Position).Distance(point) < 1e-12)
                    .ToList();
                if (onEdges.Count > 0)
                {
                    foreach (var (from, edge) in onEdges)
                    {
                        AddEdge(graph, point, from, edge.indoor);
                        AddEdge(graph, point, edge.neighbor, edge.indoor);
                    }
                    return new() { [point] = 0 };
                }
                foreach (var node in nodes)
                    if (point.Equals2D(node.Position) || VisibleInside(building, point, node.Position))
                        AddEdge(graph, point, node, indoor: true);
                if (nodes.Count == 0)
                {
                    var fallback = AttachNearestWalkway([building], graph);
                    if (fallback.Count > 0)
                    {
                        var boundary = fallback.Keys.First();
                        if (point.Equals2D(boundary.Position) || VisibleInside(building, point, boundary.Position))
                            AddEdge(graph, point, boundary, indoor: true);
                        foreach (var corner in _interiorCorners[building])
                            if (boundary.Position.Equals2D(corner.Position) || VisibleInside(building, boundary.Position, corner.Position))
                                AddEdge(graph, boundary, corner, indoor: true);
                    }
                }
                foreach (var corner in _interiorCorners[building])
                    if (point.Equals2D(corner.Position) || VisibleInside(building, point, corner.Position))
                        AddEdge(graph, point, corner, indoor: true);
                if (!graph.ContainsKey(point) && nodes.Count == 0 && _walkways.Count > 0)
                {
                    var nearest = AttachNearestWalkway([building], graph).Keys.FirstOrDefault();
                    if (nearest != null) AddEdge(graph, point, nearest, indoor: true);
                }
                return graph.ContainsKey(point) ? new() { [point] = 0 } : new();
            }

            // Snap to a segment rather than its nearest vertex, retaining the exact marker.
            // Reject connectors through buildings instead of drawing through their walls.
            var candidates = _walkways.Where(edge => graph[edge.a].Any(e => e.neighbor.Position.Equals2D(edge.b))).Select(edge =>
            {
                var projected = new LineSegment(edge.a, edge.b).ClosestPoint(point);
                return (edge, projected, distance: point.Distance(projected));
            }).OrderBy(c => c.distance);
            foreach (var candidate in candidates)
            {
                var connector = new LineString([point, candidate.projected]);
                if (_buildings.Any(b => b.Contains(new Point(candidate.projected))
                    || (connector.Length > 0 && connector.Relate(b, "T********")))) continue;
                AddEdge(graph, point, candidate.projected);
                AddEdge(graph, candidate.projected, candidate.edge.a, candidate.edge.indoor);
                AddEdge(graph, candidate.projected, candidate.edge.b, candidate.edge.indoor);
                projection = candidate.projected;
                return new() { [point] = 0 };
            }
            return new();
        }

        // Request-local fallback for named buildings without a mapped door: link the footprint
        // to the nearest walkway within ~35 m, unless the connector would cross another building.
        private Dictionary<Node, double> AttachNearestWalkway(List<Geometry> buildings,
            Dictionary<Node, List<(Node neighbor, double distance, bool indoor, bool walkable)>> graph)
        {
            var buildingSet = buildings.ToHashSet();
            var candidates = buildings.SelectMany(building =>
            {
                var area = building.EnvelopeInternal.Copy();
                area.ExpandBy(NearestWalkwayRange);
                return _walkways.Where(edge => area.Intersects(edge.a, edge.b)
                    && graph[edge.a].Any(e => e.neighbor.Position.Equals2D(edge.b))).Select(edge =>
                {
                    var nearest = DistanceOp.NearestPoints(building, new LineString([edge.a, edge.b]));
                    return (edge, boundary: nearest[0], projected: nearest[1], distance: nearest[0].Distance(nearest[1]));
                });
            }).Where(c => c.distance <= NearestWalkwayRange).OrderBy(c => c.distance);
            foreach (var candidate in candidates)
            {
                var connector = new LineString([candidate.boundary, candidate.projected]);
                if (_buildings.Any(b => !buildingSet.Contains(b) && connector.Length > 0 && connector.Relate(b, "T********"))) continue;
                AddEdge(graph, candidate.boundary, candidate.projected);
                AddEdge(graph, candidate.projected, candidate.edge.a, candidate.edge.indoor);
                AddEdge(graph, candidate.projected, candidate.edge.b, candidate.edge.indoor);
                return new() { [candidate.boundary] = 0 };
            }
            return new();
        }

        public List<double[]> GetRoute(double slat, double slon, double elat, double elon,
            string? startName = null, string? endName = null, bool avoidSub = false, bool preferIndoor = false,
            string? avoidBuildings = null)
            => GetRouteDetails(slat, slon, elat, elon, startName, endName, avoidSub, preferIndoor, avoidBuildings).Coordinates;

        public record RouteDetails(List<double[]> Coordinates, double Cost);

        public RouteDetails GetRouteDetails(double slat, double slon, double elat, double elon,
            string? startName = null, string? endName = null, bool avoidSub = false, bool preferIndoor = false,
            string? avoidBuildings = null)
        {
            var requestedStart = new Coordinate(slon, slat);
            var requestedEnd = new Coordinate(elon, elat);
            var startBuildings = BuildingsAt(requestedStart, startName);
            var endBuildings = BuildingsAt(requestedEnd, endName);
            // Request-local edges keep concurrent routes from modifying the singleton graph.
            var graph = _graph.ToDictionary(p => p.Key, p => new List<(Node neighbor, double distance, bool indoor, bool walkable)>(p.Value));
            // Indoor requests hand off at a specific entrance. Their campus leg must not
            // enter another door and take the old footprint shortcut through that building.
            var avoided = AvoidedBuildings(avoidSub, avoidBuildings);
            if (avoided.Count > 0)
            {
                foreach (var (node, edges) in graph)
                    edges.RemoveAll(edge => avoided.Any(building =>
                        new LineString([node.Position, edge.neighbor.Position]).Relate(building, "T********")));
                startBuildings = startBuildings.Where(b => !avoided.Contains(b)).ToList();
                endBuildings = endBuildings.Where(b => !avoided.Contains(b)).ToList();
            }
            var starts = Attach(requestedStart, startBuildings, startName != null, graph, out var startProjection);
            var ends = Attach(requestedEnd, endBuildings, endName != null, graph, out var endProjection);
            if (startBuildings.Count == 1 && endBuildings.Count == 1
                && ReferenceEquals(startBuildings[0], endBuildings[0])
                && startName == null && endName == null
                && startBuildings[0].Covers(new LineString([requestedStart, requestedEnd])))
            {
                AddEdge(graph, requestedStart, requestedEnd, indoor: true);
                var cost = graph[requestedStart].FirstOrDefault(e => e.neighbor.Position.Equals2D(requestedEnd)).distance;
                return new([[slat, slon], [elat, elon]], cost);
            }
            if (starts.Count == 0 || ends.Count == 0) return new([], 0);

            // Join projections on the same mapped segment without a detour to its vertices.
            if (startProjection != null && endProjection != null)
            {
                foreach (var edge in _walkways.Where(e => new LineSegment(e.a, e.b).Distance(startProjection) < 1e-9
                    && new LineSegment(e.a, e.b).Distance(endProjection) < 1e-9))
                    AddEdge(graph, startProjection, endProjection, edge.indoor);
            }

            var dist = new Dictionary<Node, double>(starts);
            var prev = new Dictionary<Node, Node>();
            var queue = new PriorityQueue<Node, double>();
            foreach (var (node, cost) in starts) queue.Enqueue(node, cost);
            Node? end = null;
            while (queue.TryDequeue(out var current, out var cost))
            {
                if (cost > dist[current]) continue;
                if (ends.ContainsKey(current)) { end = current; break; }
                foreach (var (neighbor, distance, indoor, walkable) in graph[current])
                {
                    // Car streets stay usable for short crossings but keep their penalty relative to footpaths even when indoor routes are preferred.
                    var multiplier = (preferIndoor && !indoor ? OutdoorCostMultiplier : 1.0) * (walkable ? 1.0 : NonWalkableCostMultiplier);
                    var next = cost + distance * multiplier;
                    if (dist.TryGetValue(neighbor, out var known) && next >= known) continue;
                    dist[neighbor] = next;
                    prev[neighbor] = current;
                    queue.Enqueue(neighbor, next);
                }
            }
            if (end == null) return new([], 0);
            var nodePath = new List<Node> { end };
            while (prev.TryGetValue(nodePath[^1], out var parent)) nodePath.Add(parent);
            nodePath.Reverse();
            var path = new List<Coordinate>();
            foreach (var node in nodePath)
                if (path.Count == 0 || !path[^1].Equals2D(node.Position)) path.Add(node.Position);
            // Only named buildings stop at their edge. Markers always retain exact coordinates.
            var accessPath = path.ToList();
            if (startName != null && startBuildings.Count > 0) TrimBuilding(path, startBuildings, true);
            if (endName != null && endBuildings.Count > 0) TrimBuilding(path, endBuildings, false);
            // Adjacent buildings share an edge, so trimming both ends can collapse
            // an indoor doorway crossing to a single point. Keep its access nodes
            // to give named-building requests a visible route through the doorway.
            if (path.Count < 2 && accessPath.Count >= 2) path = accessPath;
            return new(path.Select(c => new[] { c.Y, c.X }).ToList(), dist[end]);
        }

        private static void TrimBuilding(List<Coordinate> path, List<Geometry> buildings, bool start)
        {
            if (start) path.Reverse();
            for (int i = 0; i < path.Count - 1; i++)
            {
                var segment = new LineString([path[i], path[i + 1]]);
                // The path may cross whichever footprint of a multi-part building it meets first.
                var edge = buildings.SelectMany(b => b.Boundary.Intersection(segment).Coordinates)
                    .MinBy(c => c.Distance(path[i]));
                if (edge == null) continue;
                path.RemoveRange(i + 1, path.Count - i - 1);
                if (!path[^1].Equals2D(edge)) path.Add(edge);
                break;
            }
            if (start) path.Reverse();
        }

        public Dictionary<string, double[]> GetLocations()
            => _locations.ToDictionary(p => p.Key, p =>
            {
                var point = p.Value is Polygon or MultiPolygon ? p.Value.InteriorPoint : p.Value.Centroid;
                return new[] { point.Y, point.X };
            });
    }
}
