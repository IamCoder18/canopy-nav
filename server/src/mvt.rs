//! Minimal Mapbox Vector Tile v2 encoder. All geometry is tile-local, extent 4096.
use std::collections::BTreeMap;
pub fn varint(mut n: u64, out: &mut Vec<u8>) {
    while n >= 128 {
        out.push((n as u8 & 127) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}
fn uint(field: u64, n: u64, out: &mut Vec<u8>) {
    varint(field << 3, out);
    varint(n, out);
}
fn bytes(field: u64, b: &[u8], out: &mut Vec<u8>) {
    varint((field << 3) | 2, out);
    varint(b.len() as u64, out);
    out.extend(b);
}
fn zig(n: i32) -> u64 {
    ((n << 1) ^ (n >> 31)) as u32 as u64
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum GeomType {
    Point = 1,
    Line = 2,
    Polygon = 3,
}
#[derive(Clone, Debug)]
pub struct Feature {
    pub class: String,
    pub name: String,
    pub geom_type: GeomType,
    pub paths: Vec<Vec<[i32; 2]>>,
    /// Building height in metres (`render_height` tag, uint64). `None` omits
    /// the tag and the client falls back to its default extrusion height.
    pub render_height: Option<u64>,
}
pub fn geometry(f: &Feature) -> Vec<u8> {
    let mut out = vec![];
    let mut cursor = [0i32; 2];
    match f.geom_type {
        GeomType::Point => {
            for path in &f.paths {
                if path.is_empty() {
                    continue;
                }
                varint(((path.len() as u64) << 3) | 1, &mut out); // MoveTo
                for p in path {
                    varint(zig(p[0] - cursor[0]), &mut out);
                    varint(zig(p[1] - cursor[1]), &mut out);
                    cursor = *p;
                }
            }
        }
        GeomType::Line | GeomType::Polygon => {
            let polygon = f.geom_type == GeomType::Polygon;
            for path in &f.paths {
                if path.len() < if polygon { 3 } else { 2 } {
                    continue;
                }
                varint(9, &mut out); // MoveTo count 1
                varint(zig(path[0][0] - cursor[0]), &mut out);
                varint(zig(path[0][1] - cursor[1]), &mut out);
                cursor = path[0];
                varint((((path.len() - 1) as u64) << 3) | 2, &mut out);
                for p in &path[1..] {
                    varint(zig(p[0] - cursor[0]), &mut out);
                    varint(zig(p[1] - cursor[1]), &mut out);
                    cursor = *p;
                }
                if polygon {
                    varint(15, &mut out);
                } // ClosePath count 1
            }
        }
    }
    out
}
pub fn encode(layers: &BTreeMap<&str, Vec<Feature>>) -> Vec<u8> {
    let mut tile = vec![];
    for (name, features) in layers {
        let mut layer = vec![];
        bytes(1, name.as_bytes(), &mut layer);
        // Tag values: strings (class/name) and uint64s (render_height) share
        // one values table, so a feature's tag indices stay aligned.
        enum Value {
            Str(String),
            Uint(u64),
        }
        let mut values: Vec<Value> = vec![];
        let mut value_ids = BTreeMap::new();
        let mut height_ids = BTreeMap::new();
        let has_height = features.iter().any(|f| f.render_height.is_some());
        for f in features {
            for v in [&f.class, &f.name] {
                if !value_ids.contains_key(v) {
                    let i = values.len() as u64;
                    values.push(Value::Str(v.clone()));
                    value_ids.insert(v.clone(), i);
                }
            }
            if let Some(h) = f.render_height {
                if !height_ids.contains_key(&h) {
                    let i = values.len() as u64;
                    values.push(Value::Uint(h));
                    height_ids.insert(h, i);
                }
            }
        }
        for f in features {
            let mut feature = vec![];
            let mut tags = vec![];
            varint(0, &mut tags);
            varint(value_ids[&f.class], &mut tags);
            if !f.name.is_empty() {
                varint(1, &mut tags);
                varint(value_ids[&f.name], &mut tags);
            }
            if let Some(h) = f.render_height {
                varint(2, &mut tags);
                varint(height_ids[&h], &mut tags);
            }
            bytes(2, &tags, &mut feature);
            uint(3, f.geom_type as u64, &mut feature);
            bytes(4, &geometry(f), &mut feature);
            bytes(2, &feature, &mut layer);
        }
        bytes(3, b"class", &mut layer);
        bytes(3, b"name", &mut layer);
        if has_height {
            bytes(3, b"render_height", &mut layer);
        }
        for value in values {
            let mut v = vec![];
            match value {
                Value::Str(s) => bytes(1, s.as_bytes(), &mut v),
                // Tile.Value field 5 is uint64.
                Value::Uint(n) => uint(5, n, &mut v),
            }
            bytes(4, &v, &mut layer);
        }
        uint(5, 4096, &mut layer);
        uint(15, 2, &mut layer);
        bytes(3, &layer, &mut tile);
    }
    tile
}
