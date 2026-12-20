//! Shared two-pass OSM extraction. Retain only tagged features, member ways,
//! and referenced coordinates; never materialise the entire PBF node table.
use crate::{Error, Result};
use osmpbf::{Element, ElementReader};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
};
pub type Tags = BTreeMap<String, String>;
pub type Point = [f64; 2];
#[derive(Clone)]
pub struct Way {
    pub id: i64,
    pub refs: Vec<i64>,
    pub tags: Tags,
}
#[derive(Clone)]
pub struct Relation {
    pub id: i64,
    pub members: Vec<(i64, String)>,
    pub tags: Tags,
}
pub struct Data {
    pub ways: BTreeMap<i64, Way>,
    pub nodes: BTreeMap<i64, Point>,
    pub places: BTreeMap<i64, (Point, Tags)>,
    pub relations: BTreeMap<i64, Relation>,
}
fn tags<'a>(it: impl Iterator<Item = (&'a str, &'a str)>) -> Tags {
    it.map(|(k, v)| (k.into(), v.into())).collect()
}
fn interesting(t: &Tags) -> bool {
    [
        "name",
        "addr:housenumber",
        "highway",
        "waterway",
        "water",
        "landuse",
        "leisure",
        "natural",
        "boundary",
        "building",
        "place",
        "amenity",
        "shop",
        "tourism",
        "office",
        "healthcare",
        "craft",
        "historic",
        "aeroway",
        "railway",
        "brand",
    ]
    .iter()
    .any(|k| t.contains_key(*k))
}
pub fn extract(paths: &[PathBuf]) -> Result<Data> {
    let mut d = Data {
        ways: BTreeMap::new(),
        nodes: BTreeMap::new(),
        places: BTreeMap::new(),
        relations: BTreeMap::new(),
    };
    let mut member_ids = BTreeSet::new();
    // Relations first so untagged boundary/multipolygon members survive pass 1.
    for path in paths {
        ElementReader::from_path(path)
            .map_err(pbf_error)?
            .for_each(|e| {
                if let Element::Relation(r) = e {
                    let t = tags(r.tags());
                    if interesting(&t) {
                        let members: Vec<_> = r
                            .members()
                            .filter(|m| matches!(m.member_type, osmpbf::RelMemberType::Way))
                            .map(|m| (m.member_id, m.role().unwrap_or("").to_owned()))
                            .collect();
                        member_ids.extend(members.iter().map(|(id, _)| *id));
                        d.relations.entry(r.id()).or_insert(Relation {
                            id: r.id(),
                            members,
                            tags: t,
                        });
                    }
                }
            })
            .map_err(pbf_error)?;
    }
    let mut needed: BTreeSet<i64> = BTreeSet::new();
    for path in paths {
        ElementReader::from_path(path)
            .map_err(pbf_error)?
            .for_each(|e| {
                if let Element::Way(w) = e {
                    let t = tags(w.tags());
                    if interesting(&t) || member_ids.contains(&w.id()) {
                        let refs: Vec<_> = w.refs().collect();
                        needed.extend(&refs);
                        d.ways.entry(w.id()).or_insert(Way {
                            id: w.id(),
                            refs,
                            tags: t,
                        });
                    }
                }
            })
            .map_err(pbf_error)?;
    }
    for path in paths {
        ElementReader::from_path(path)
            .map_err(pbf_error)?
            .for_each(|e| {
                let node = match e {
                    Element::Node(n) => Some((n.id(), [n.lon(), n.lat()], tags(n.tags()))),
                    Element::DenseNode(n) => Some((n.id(), [n.lon(), n.lat()], tags(n.tags()))),
                    _ => None,
                };
                if let Some((id, p, t)) = node {
                    if needed.contains(&id) {
                        d.nodes.entry(id).or_insert(p);
                    }
                    if interesting(&t) {
                        d.places.entry(id).or_insert((p, t));
                    }
                }
            })
            .map_err(pbf_error)?;
    }
    Ok(d)
}
fn pbf_error(e: impl std::fmt::Display) -> Error {
    Error::new("input_not_pbf", e.to_string())
}
impl Data {
    pub fn line(&self, way: &Way) -> Vec<Point> {
        way.refs
            .iter()
            .filter_map(|id| self.nodes.get(id).copied())
            .collect()
    }
    /// Extracts may omit references at their edge. Never join a road across an
    /// absent node: that would draw a connection that the input does not supply.
    pub fn runs(&self, way: &Way) -> Vec<Vec<Point>> {
        way.refs
            .split(|id| !self.nodes.contains_key(id))
            .filter(|refs| refs.len() >= 2)
            .map(|refs| refs.iter().map(|id| self.nodes[id]).collect())
            .collect()
    }
    /// Join relation rings on OSM node identity, not floating point proximity.
    pub fn rings(&self, r: &Relation, inner: bool) -> Vec<Vec<Point>> {
        let mut pieces: Vec<Vec<i64>> = r
            .members
            .iter()
            .filter(|(_, role)| (role == "inner") == inner)
            .filter_map(|(id, _)| self.ways.get(id).map(|w| w.refs.clone()))
            .collect();
        let mut rings = vec![];
        while let Some(mut line) = pieces.pop() {
            loop {
                if line.first() == line.last() {
                    break;
                }
                let found = pieces
                    .iter()
                    .position(|p| p.first() == line.last() || p.last() == line.last());
                let Some(i) = found else {
                    break;
                };
                let mut next = pieces.swap_remove(i);
                if next.last() == line.last() {
                    next.reverse();
                }
                line.extend(next.into_iter().skip(1));
            }
            if line.len() >= 4 && line.first() == line.last() {
                let points: Vec<_> = line
                    .iter()
                    .filter_map(|id| self.nodes.get(id).copied())
                    .collect();
                if points.len() == line.len() {
                    rings.push(points);
                }
            }
        }
        rings
    }
}
#[derive(Clone)]
pub struct Feature {
    pub layer: &'static str,
    pub class: String,
    pub name: String,
    pub points: Vec<Point>,
    pub holes: Vec<Vec<Point>>,
    pub geom_type: crate::mvt::GeomType,
    pub min_zoom: u8,
    /// Building height in metres, from `height` / `building:levels` tags.
    /// `None` lets the client fall back to its default extrusion height.
    pub render_height: Option<f64>,
}
pub fn road_zoom(s: &str) -> Option<u8> {
    Some(match s {
        // Links (`*_link`) take their parent road's zoom; the class string
        // itself is kept, and the client palette has a colour for every
        // link class emitted here (see `roadClassColourTable` in style.ts).
        "motorway" | "trunk" | "motorway_link" | "trunk_link" => 0,
        "primary" | "primary_link" => 8,
        "secondary" | "secondary_link" => 10,
        "tertiary" | "tertiary_link" => 12,
        "residential" | "unclassified" | "road" | "residential_link" => 13,
        "living_street" | "living_street_link" => 14,
        "service" | "track" | "service_link" => 15,
        _ => return None,
    })
}

fn building_height(t: &Tags) -> Option<f64> {
    let parse = |raw: &str| -> Option<f64> {
        let cleaned = raw.trim().trim_end_matches("m").trim();
        let n: f64 = cleaned.parse().ok()?;
        n.is_finite().then_some(n)
    };
    if let Some(h) = t.get("height").and_then(|s| parse(s)) {
        return Some(h.clamp(2.0, 500.0));
    }
    if let Some(levels) = t.get("building:levels").and_then(|s| parse(s)) {
        // ~3 m per storey, plus a small allowance for roof/parapet.
        return Some((levels * 3.0 + 1.0).clamp(2.0, 500.0));
    }
    None
}
fn classification(t: &Tags) -> Option<(&'static str, String, crate::mvt::GeomType, u8)> {
    use crate::mvt::GeomType;
    if let Some(h) = t.get("highway") {
        return road_zoom(h).map(|z| ("roads", h.clone(), GeomType::Line, z));
    }
    if let Some(w) = t.get("waterway") {
        return Some(("water", w.clone(), GeomType::Line, 5));
    }
    if t.get("natural").is_some_and(|s| s == "water") || t.contains_key("water") {
        return Some(("water", "water".into(), GeomType::Polygon, 5));
    }
    for k in ["landuse", "leisure", "natural"] {
        if let Some(c) = t.get(k) {
            if [
                "forest",
                "wood",
                "grass",
                "meadow",
                "park",
                "garden",
                "recreation_ground",
                "grassland",
                "scrub",
                "heath",
                "nature_reserve",
            ]
            .contains(&c.as_str())
            {
                return Some(("green", c.clone(), GeomType::Polygon, 5));
            }
        }
    }
    if let Some(c) = t.get("landuse").filter(|s| !s.is_empty()) {
        return Some(("landuse", c.clone(), GeomType::Polygon, 10));
    }
    if let Some(c) = t.get("building").filter(|s| !s.is_empty() && *s != "no") {
        return Some(("building", c.clone(), GeomType::Polygon, 14));
    }
    None
}
fn point_classification(t: &Tags) -> Option<(&'static str, String, String, u8)> {
    let name = t.get("name").filter(|s| !s.is_empty())?;
    if let Some(c) = t.get("place").filter(|s| {
        matches!(
            s.as_str(),
            "country"
                | "state"
                | "city"
                | "town"
                | "village"
                | "hamlet"
                | "suburb"
                | "neighbourhood"
        )
    }) {
        return Some(("place", c.clone(), name.clone(), 5));
    }
    // `healthcare`/`craft`/`historic`/`office` are retained by `interesting()`,
    // so emit them as POIs too rather than dropping named features silently.
    for k in ["amenity", "shop", "tourism", "healthcare", "craft", "historic", "office"] {
        if let Some(c) = t.get(k).filter(|s| !s.is_empty()) {
            return Some(("poi", c.clone(), name.clone(), 14));
        }
    }
    None
}
fn polygon_centroid(points: &[Point]) -> Option<Point> {
    use geo::Centroid;
    geo::Polygon::new(
        geo::LineString::from(points.iter().map(|p| (p[0], p[1])).collect::<Vec<_>>()),
        vec![],
    )
    .centroid()
    .map(|c| [c.x(), c.y()])
}
pub fn features(d: &Data) -> Vec<Feature> {
    use crate::mvt::GeomType;
    let mut out = vec![];
    let mut members = BTreeSet::new();
    for r in d.relations.values() {
        let outer_rings = d.rings(r, false);
        if let Some((layer, class, GeomType::Polygon, z)) = classification(&r.tags) {
            let holes = d.rings(r, true);
            for points in &outer_rings {
                let polygon = geo::Polygon::new(
                    geo::LineString::from(points.iter().map(|p| (p[0], p[1])).collect::<Vec<_>>()),
                    vec![],
                );
                use geo::Contains;
                let contained = holes
                    .iter()
                    .filter(|h| polygon.contains(&geo::Point::new(h[0][0], h[0][1])))
                    .cloned()
                    .collect();
                out.push(Feature {
                    layer,
                    class: class.clone(),
                    name: r.tags.get("name").cloned().unwrap_or_default(),
                    points: points.clone(),
                    holes: contained,
                    geom_type: GeomType::Polygon,
                    min_zoom: z,
                    render_height: (layer == "building").then(|| building_height(&r.tags)).flatten(),
                });
            }
            members.extend(r.members.iter().map(|(id, _)| *id));
        }
        if let Some((layer @ "poi", class, name, z)) = point_classification(&r.tags) {
            if let Some(pt) = outer_rings.first().and_then(|ring| polygon_centroid(ring)) {
                out.push(Feature {
                    layer,
                    class,
                    name,
                    points: vec![pt],
                    holes: vec![],
                    geom_type: GeomType::Point,
                    min_zoom: z,
                    render_height: None,
                });
            }
        }
    }
    for w in d.ways.values() {
        if members.contains(&w.id) {
            continue;
        }
        if let Some((layer, class, geom_type, z)) = classification(&w.tags) {
            let runs = if geom_type == GeomType::Polygon {
                let points = d.line(w);
                if points.len() == w.refs.len()
                    && points.len() >= 4
                    && w.refs.first() == w.refs.last()
                {
                    vec![points]
                } else {
                    vec![]
                }
            } else {
                d.runs(w)
            };
            for points in runs {
                out.push(Feature {
                    layer,
                    class: class.clone(),
                    name: w.tags.get("name").cloned().unwrap_or_default(),
                    points,
                    holes: vec![],
                    geom_type,
                    min_zoom: z,
                    render_height: (layer == "building").then(|| building_height(&w.tags)).flatten(),
                });
            }
        }
        if let Some((layer @ "poi", class, name, z)) = point_classification(&w.tags) {
            let points = d.line(w);
            let closed = points.len() == w.refs.len()
                && points.len() >= 4
                && w.refs.first() == w.refs.last();
            let pt = if closed {
                polygon_centroid(&points)
            } else {
                points.get(points.len() / 2).copied()
            };
            if let Some(pt) = pt {
                out.push(Feature {
                    layer,
                    class,
                    name,
                    points: vec![pt],
                    holes: vec![],
                    geom_type: GeomType::Point,
                    min_zoom: z,
                    render_height: None,
                });
            }
        }
    }
    for (p, t) in d.places.values() {
        if let Some((layer, class, name, min_zoom)) = point_classification(t) {
            out.push(Feature {
                layer,
                class,
                name,
                points: vec![*p],
                holes: vec![],
                geom_type: GeomType::Point,
                min_zoom,
                render_height: None,
            });
        }
    }
    out
}
