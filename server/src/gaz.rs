use crate::{
    Result,
    render::{Data, Point, Tags},
};
use geo::{Area, BoundingRect, Centroid, Contains, LineString, Point as GeoPoint, Polygon};
use rstar::{AABB, RTree, RTreeObject};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::Write,
    path::Path,
};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub osm: String,
    pub lat: f64,
    pub lon: f64,
    pub importance: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suburb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub postcode: Option<String>,
    pub alt: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub street: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub house: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cuisine: Option<String>,
}
const POI_TAGS: &[&str] = &[
    "amenity",
    "shop",
    "tourism",
    "leisure",
    "office",
    "historic",
    "healthcare",
    "craft",
    "aeroway",
    "railway",
    "public_transport",
    "club",
];
fn non_empty_tag(t: &Tags, k: &str) -> Option<String> {
    t.get(k)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
fn polygon(p: &[Point], holes: &[Vec<Point>]) -> Polygon {
    let line = |p: &[Point]| LineString::from(p.iter().map(|p| (p[0], p[1])).collect::<Vec<_>>());
    Polygon::new(line(p), holes.iter().map(|h| line(h)).collect())
}
fn entry(id: String, t: &Tags, p: Point) -> Option<Entry> {
    let house = non_empty_tag(t, "addr:housenumber");
    let street = non_empty_tag(t, "addr:street");
    let has_poi = POI_TAGS.iter().any(|k| t.contains_key(*k));
    let primary_name = non_empty_tag(t, "name").or_else(|| {
        if has_poi {
            non_empty_tag(t, "brand")
        } else {
            None
        }
    });
    let (name, kind, osm) = if let Some(n) = primary_name {
        let (kind, osm) = if let Some(v) = non_empty_tag(t, "place") {
            (v.clone(), format!("place/{v}"))
        } else if let Some(v) = non_empty_tag(t, "highway") {
            ("street".into(), format!("highway/{v}"))
        } else if let Some(v) = non_empty_tag(t, "waterway") {
            ("water".into(), format!("waterway/{v}"))
        } else if t.get("natural").is_some_and(|v| v == "water") {
            ("water".into(), "natural/water".into())
        } else if let Some(v) = non_empty_tag(t, "water") {
            ("water".into(), format!("water/{v}"))
        } else if t.get("boundary").is_some_and(|v| v == "administrative") {
            let kind = match t.get("admin_level").map(String::as_str) {
                Some("2") => "country",
                Some("3" | "4") => "state",
                Some("8") => "city",
                _ => "area",
            };
            (kind.into(), "boundary/administrative".into())
        } else if let Some((k, v)) = POI_TAGS
            .iter()
            .find_map(|k| non_empty_tag(t, k).map(|v| (*k, v)))
        {
            ("poi".into(), format!("{k}/{v}"))
        } else {
            let (k, v) = ["natural", "landuse", "building", "type", "name"]
                .iter()
                .find_map(|k| non_empty_tag(t, k).map(|v| (*k, v)))
                .unwrap_or(("area", n.clone()));
            ("area".into(), format!("{k}/{v}"))
        };
        (n, kind, osm)
    } else if let Some(h) = &house {
        (
            format!("{} {}", h, street.as_deref().unwrap_or(""))
                .trim()
                .to_owned(),
            "house".into(),
            format!("addr:housenumber/{h}"),
        )
    } else {
        return None;
    };
    let base: f64 = match kind.as_str() {
        "country" => 0.75,
        "state" => 0.65,
        "city" => 0.55,
        "town" => 0.45,
        "village" => 0.38,
        "suburb" => 0.32,
        "street" => 0.25,
        "house" => 0.12,
        _ => 0.2,
    };
    let population = t
        .get("population")
        .and_then(|s| s.replace([',', ' '], "").parse::<f64>().ok())
        .unwrap_or(0.0);
    let admin = t
        .get("admin_level")
        .and_then(|s| s.parse::<f64>().ok())
        .map(|l| (12.0 - l).max(0.0) * 0.008)
        .unwrap_or(0.0);
    let mut alt: Vec<_> = t
        .iter()
        .filter(|(k, _)| {
            k.starts_with("name:")
                || [
                    "alt_name",
                    "official_name",
                    "ref",
                    "short_name",
                    "old_name",
                    "loc_name",
                    "int_name",
                    "brand",
                    "branch",
                    "operator",
                ]
                .contains(&k.as_str())
        })
        .flat_map(|(_, v)| v.split(';').map(str::trim).map(str::to_owned))
        .filter(|v| !v.is_empty() && v != &name)
        .collect();
    alt.sort();
    alt.dedup();
    Some(Entry {
        id,
        name,
        kind,
        osm,
        lat: p[1],
        lon: p[0],
        importance: (base + population.max(1.0).log10() * 0.025 + admin).min(1.0),
        city: non_empty_tag(t, "addr:city"),
        state: non_empty_tag(t, "addr:state").or_else(|| non_empty_tag(t, "addr:province")),
        country: non_empty_tag(t, "addr:country"),
        suburb: non_empty_tag(t, "addr:suburb").or_else(|| non_empty_tag(t, "addr:neighbourhood")),
        postcode: non_empty_tag(t, "addr:postcode"),
        alt,
        street,
        house,
        brand: non_empty_tag(t, "brand"),
        branch: non_empty_tag(t, "branch"),
        cuisine: non_empty_tag(t, "cuisine"),
    })
}
struct Admin {
    level: u8,
    name: String,
    polygon: Polygon,
}
impl RTreeObject for Admin {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        let b = self.polygon.bounding_rect().unwrap();
        AABB::from_corners([b.min().x, b.min().y], [b.max().x, b.max().y])
    }
}
fn context(admins: &RTree<Admin>, point: Point) -> [Option<String>; 4] {
    let mut hits: Vec<_> = admins
        .locate_in_envelope_intersecting(&AABB::from_point(point))
        .filter(|a| a.polygon.contains(&GeoPoint::new(point[0], point[1])))
        .collect();
    hits.sort_by(|a, b| {
        a.level
            .cmp(&b.level)
            .then(
                b.polygon
                    .unsigned_area()
                    .total_cmp(&a.polygon.unsigned_area()),
            )
            .then(a.name.cmp(&b.name))
    });
    let mut result = [None, None, None, None];
    for a in hits {
        match a.level {
            2 => result[3] = Some(a.name.clone()),
            3 | 4 => result[2] = Some(a.name.clone()),
            6..=8 => result[1] = Some(a.name.clone()),
            9 | 10 => result[0] = Some(a.name.clone()),
            _ => {}
        }
    }
    result
}
pub fn entries(d: &Data, cap: usize) -> Vec<Entry> {
    let mut admins = vec![];
    for r in d.relations.values() {
        if r.tags.get("boundary").is_none_or(|v| v != "administrative") {
            continue;
        }
        let (Some(name), Some(level)) = (
            r.tags.get("name"),
            r.tags.get("admin_level").and_then(|v| v.parse::<u8>().ok()),
        ) else {
            continue;
        };
        let holes = d.rings(r, true);
        for p in d.rings(r, false) {
            let outer = polygon(&p, &[]);
            let inner: Vec<_> = holes
                .iter()
                .filter(|h| outer.contains(&GeoPoint::new(h[0][0], h[0][1])))
                .cloned()
                .collect();
            admins.push(Admin {
                level,
                name: name.clone(),
                polygon: polygon(&p, &inner),
            });
        }
    }
    for w in d.ways.values() {
        if w.tags.get("boundary").is_none_or(|v| v != "administrative") {
            continue;
        }
        let (Some(name), Some(level)) = (
            w.tags.get("name"),
            w.tags.get("admin_level").and_then(|v| v.parse::<u8>().ok()),
        ) else {
            continue;
        };
        let p = d.line(w);
        if p.len() == w.refs.len() && p.len() >= 4 && p.first() == p.last() {
            admins.push(Admin {
                level,
                name: name.clone(),
                polygon: polygon(&p, &[]),
            });
        }
    }
    let admins = RTree::bulk_load(admins);
    let mut out = vec![];
    for (id, (p, t)) in &d.places {
        if let Some(e) = entry(format!("node/{id}"), t, *p) {
            out.push(e);
        }
    }
    let mut streets: BTreeMap<String, Vec<(&crate::render::Way, Vec<Point>)>> = BTreeMap::new();
    for w in d.ways.values() {
        let points = d.line(w);
        if points.is_empty() {
            continue;
        }
        if w.tags.contains_key("highway")
            && w.tags.get("name").is_some_and(|n| !n.trim().is_empty())
            && !w.tags.contains_key("addr:housenumber")
        {
            for run in d.runs(w) {
                let ctx = context(&admins, run[run.len() / 2]);
                streets
                    .entry(format!(
                        "{}\0{:?}",
                        w.tags["name"].to_lowercase(),
                        &ctx[1..]
                    ))
                    .or_default()
                    .push((w, run));
            }
            continue;
        }
        let p =
            if points.len() == w.refs.len() && points.len() >= 4 && points.first() == points.last()
            {
                polygon(&points, &[])
                    .centroid()
                    .map(|p| [p.x(), p.y()])
                    .unwrap_or(points[0])
            } else {
                points[points.len() / 2]
            };
        if let Some(e) = entry(format!("way/{}", w.id), &w.tags, p) {
            out.push(e);
        }
    }
    for parts in streets.values() {
        // Length-weighted midpoint across all fragments, never one row per way.
        let segments: Vec<_> = parts
            .iter()
            .flat_map(|(_, p)| p.windows(2).map(|s| (s[0], s[1])))
            .collect();
        let len =
            |a: Point, b: Point| ((a[0] - b[0]) * (a[1].to_radians().cos())).hypot(a[1] - b[1]);
        let mut left = segments.iter().map(|(a, b)| len(*a, *b)).sum::<f64>() / 2.0;
        let mut p = parts[0].1[0];
        for (a, b) in segments {
            let l = len(a, b);
            if left <= l && l > 0.0 {
                let f = left / l;
                p = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                break;
            }
            left -= l;
        }
        if let Some(mut e) = entry(format!("way/{}", parts[0].0.id), &parts[0].0.tags, p) {
            for (w, _) in parts.iter().skip(1) {
                if let Some(other) = entry(String::new(), &w.tags, p) {
                    e.alt.extend(other.alt);
                }
            }
            e.alt.sort();
            e.alt.dedup();
            out.push(e);
        }
    }
    for r in d.relations.values() {
        let rings = d.rings(r, false);
        if rings.is_empty() {
            continue;
        }
        if let Some(p) = polygon(&rings[0], &[]).centroid() {
            if let Some(e) = entry(format!("relation/{}", r.id), &r.tags, [p.x(), p.y()]) {
                out.push(e);
            }
        }
    }
    for e in &mut out {
        let [suburb, city, state, country] = context(&admins, [e.lon, e.lat]);
        if suburb.is_some() {
            e.suburb = suburb;
        }
        if city.is_some() {
            e.city = city;
        }
        if state.is_some() {
            e.state = state;
        }
        if country.is_some() {
            e.country = country;
        }
    }
    out.sort_by(|a, b| b.importance.total_cmp(&a.importance).then(a.id.cmp(&b.id)));
    if cap > 0 {
        out.truncate(cap);
    }
    out
}
pub fn write(entries: &[Entry], path: &Path) -> Result<()> {
    let mut gz = flate2::GzBuilder::new()
        .mtime(0)
        .write(File::create(path)?, flate2::Compression::default());
    for e in entries {
        serde_json::to_writer(&mut gz, e)?;
        gz.write_all(b"\n")?;
    }
    gz.finish()?;
    Ok(())
}

/// Fold text identically to `src/search/text.ts`: NFKD + strip combining marks,
/// lowercase, drop apostrophes, `&` -> `and`, collapse non-alphanumerics to single spaces.
pub fn fold_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for ch in s.nfkd() {
        if ('\u{0300}'..='\u{036f}').contains(&ch) {
            continue;
        }
        for lc in ch.to_lowercase() {
            if matches!(lc, '\'' | '\u{2019}' | '\u{02bc}') {
                continue;
            }
            if lc == '&' {
                if !prev_space {
                    out.push(' ');
                }
                out.push_str("and ");
                prev_space = true;
                continue;
            }
            if lc.is_alphanumeric() {
                out.push(lc);
                prev_space = false;
            } else if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn expand_abbrevs(tok: &str) -> &'static [&'static str] {
    match tok {
        "st" => &["street", "saint"],
        "str" | "strt" => &["street", "st"],
        "street" => &["st"],
        "saint" => &["st"],
        "ave" | "av" => &["avenue"],
        "avenue" => &["ave", "av"],
        "rd" => &["road"],
        "road" => &["rd"],
        "dr" => &["drive"],
        "drive" => &["dr"],
        "blvd" | "boul" => &["boulevard"],
        "boulevard" => &["blvd"],
        "hwy" => &["highway"],
        "highway" => &["hwy"],
        "expy" => &["expressway"],
        "expressway" => &["expy"],
        "pkwy" | "pky" => &["parkway"],
        "parkway" => &["pkwy"],
        "ln" => &["lane"],
        "lane" => &["ln"],
        "ct" => &["court"],
        "court" => &["ct"],
        "pl" => &["place"],
        "place" => &["pl"],
        "sq" => &["square"],
        "square" => &["sq"],
        "ter" | "terr" => &["terrace"],
        "terrace" => &["ter"],
        "trl" => &["trail"],
        "trail" => &["trl"],
        "cir" => &["circle"],
        "circle" => &["cir"],
        "ctr" => &["center", "centre"],
        "center" => &["ctr", "centre"],
        "centre" => &["ctr", "center"],
        "plz" => &["plaza"],
        "plaza" => &["plz"],
        "hbr" => &["harbor", "harbour"],
        "harbor" => &["hbr", "harbour"],
        "harbour" => &["hbr", "harbor"],
        "mt" => &["mount"],
        "mount" => &["mt"],
        "ft" => &["fort"],
        "fort" => &["ft"],
        "n" => &["north"],
        "north" => &["n"],
        "s" => &["south"],
        "south" => &["s"],
        "e" => &["east"],
        "east" => &["e"],
        "w" => &["west"],
        "west" => &["w"],
        "ne" => &["northeast"],
        "northeast" => &["ne"],
        "nw" => &["northwest"],
        "northwest" => &["nw"],
        "se" => &["southeast"],
        "southeast" => &["se"],
        "sw" => &["southwest"],
        "southwest" => &["sw"],
        "intl" => &["international"],
        "international" => &["intl"],
        _ => &[],
    }
}

pub fn char_mask(tok: &str) -> u32 {
    let mut mask = 0u32;
    for ch in tok.chars() {
        match ch {
            'a'..='z' => mask |= 1u32 << (ch as u32 - 'a' as u32),
            '0'..='9' => mask |= 1u32 << 26,
            _ => mask |= 1u32 << 27,
        }
    }
    mask
}

fn entry_cat(e: &Entry) -> String {
    if e.kind == "poi" {
        e.osm.split('/').nth(1).unwrap_or("poi").to_owned()
    } else if e.kind == "house" {
        "address".to_owned()
    } else {
        e.kind.clone()
    }
}

pub fn write_sqlite(entries: &[Entry], path: &Path) -> Result<()> {
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    let mut conn = rusqlite::Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode=OFF;
         PRAGMA synchronous=OFF;
         PRAGMA page_size=4096;
         PRAGMA temp_store=MEMORY;
         CREATE TABLE places (
           rowid INTEGER PRIMARY KEY,
           osm_id TEXT NOT NULL,
           name TEXT NOT NULL,
           type TEXT NOT NULL,
           osm TEXT NOT NULL,
           cat TEXT NOT NULL,
           lat REAL NOT NULL,
           lon REAL NOT NULL,
           gx INTEGER NOT NULL,
           gy INTEGER NOT NULL,
           importance REAL NOT NULL,
           city TEXT,
           state TEXT,
           country TEXT,
           suburb TEXT,
           postcode TEXT,
           street TEXT,
           house TEXT,
           brand TEXT,
           branch TEXT,
           cuisine TEXT,
           alt TEXT,
           search_text TEXT NOT NULL
         );
         CREATE VIRTUAL TABLE places_fts USING fts4(
           content=\"places\",
           search_text,
           tokenize=simple
         );
         CREATE TABLE vocab (
           tok TEXT PRIMARY KEY,
           len INTEGER NOT NULL,
           mask INTEGER NOT NULL
         );",
    )?;

    let mut vocab: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    {
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO places (
                   rowid, osm_id, name, type, osm, cat, lat, lon, gx, gy, importance,
                   city, state, country, suburb, postcode, street, house, brand, branch, cuisine,
                   alt, search_text
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)",
            )?;

            for (idx, e) in entries.iter().enumerate() {
                let rowid = (idx + 1) as i64;
                let cat = entry_cat(e);
                let gx = (e.lon.clamp(-180.0, 180.0) * 20.0).floor() as i64;
                let gy = (e.lat.clamp(-90.0, 90.0) * 20.0).floor() as i64;
                let alt_json = if e.alt.is_empty() {
                    None
                } else {
                    Some(serde_json::to_string(&e.alt)?)
                };

                let mut seen: HashSet<String> = HashSet::new();
                let mut tokens: Vec<String> = Vec::new();
                let mut push_field = |text: &str, record_vocab: bool| {
                    let folded = fold_text(text);
                    if folded.is_empty() {
                        return;
                    }
                    for tok in folded.split(' ') {
                        if tok.is_empty() {
                            continue;
                        }
                        if record_vocab
                            && !tok.bytes().all(|b| b.is_ascii_digit())
                            && tok.chars().count() >= 3
                        {
                            vocab.entry(tok.to_owned()).or_insert_with(|| {
                                (tok.chars().count() as i64, char_mask(tok) as i64)
                            });
                        }
                        if seen.insert(tok.to_owned()) {
                            tokens.push(tok.to_owned());
                        }
                        for exp in expand_abbrevs(tok) {
                            if seen.insert((*exp).to_owned()) {
                                tokens.push((*exp).to_owned());
                            }
                        }
                    }
                };

                push_field(&e.name, true);
                for a in &e.alt {
                    push_field(a, true);
                }
                if let Some(brand) = &e.brand {
                    push_field(brand, true);
                }
                if let Some(branch) = &e.branch {
                    push_field(branch, true);
                }
                if let Some(house) = &e.house {
                    push_field(house, false);
                }
                if let Some(street) = &e.street {
                    push_field(street, true);
                }
                if let Some(suburb) = &e.suburb {
                    push_field(suburb, true);
                }
                if let Some(city) = &e.city {
                    push_field(city, true);
                }
                if let Some(state) = &e.state {
                    push_field(state, false);
                }
                if let Some(country) = &e.country {
                    push_field(country, false);
                }
                if let Some(postcode) = &e.postcode {
                    push_field(postcode, false);
                }
                let cat_spaced = cat.replace('_', " ");
                push_field(&cat_spaced, true);
                if let Some(cuisine) = &e.cuisine {
                    let cuisine_spaced = cuisine.replace([';', '_'], " ");
                    push_field(&cuisine_spaced, true);
                }

                let search_text = tokens.join(" ");
                stmt.execute(params![
                    rowid,
                    &e.id,
                    &e.name,
                    &e.kind,
                    &e.osm,
                    &cat,
                    e.lat,
                    e.lon,
                    gx,
                    gy,
                    e.importance,
                    &e.city,
                    &e.state,
                    &e.country,
                    &e.suburb,
                    &e.postcode,
                    &e.street,
                    &e.house,
                    &e.brand,
                    &e.branch,
                    &e.cuisine,
                    &alt_json,
                    &search_text,
                ])?;
            }
        }
        {
            let mut vstmt = tx.prepare("INSERT INTO vocab (tok, len, mask) VALUES (?1, ?2, ?3)")?;
            for (tok, (len, mask)) in vocab {
                vstmt.execute(params![tok, len, mask])?;
            }
        }
        tx.commit()?;
    }

    conn.execute_batch(
        "INSERT INTO places_fts(docid, search_text) SELECT rowid, search_text FROM places;
         INSERT INTO places_fts(places_fts) VALUES('optimize');
         CREATE INDEX idx_places_cell ON places(gy, gx, importance DESC);
         CREATE INDEX idx_places_cat_cell ON places(cat, gy, gx);
         CREATE INDEX idx_places_cat ON places(cat);
         CREATE INDEX idx_vocab_len ON vocab(len);",
    )?;
    Ok(())
}
