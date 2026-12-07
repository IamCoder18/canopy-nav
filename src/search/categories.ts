/**
 * Grouped POI category definitions for Quick Categories and offline browse.
 *
 * OSM uses fine-grained tags (`restaurant`, `fast_food`, `cafe`, `supermarket`,
 * `department_store`, `convenience`, etc.), so filtering for a single literal tag
 * misses most matching places (for example "Food" missing `fast_food` and
 * "Groceries" missing `department_store`). Mapping each UI chip to its OSM
 * tag group fixes both JS gazetteer browse and native SQLite spatial browse.
 */

export const CATEGORY_GROUPS: Record<string, readonly string[]> = {
  restaurant: ['restaurant', 'fast_food', 'cafe', 'food_court', 'pub', 'bar', 'bakery', 'ice_cream'],
  fuel: ['fuel', 'charging_station'],
  cafe: ['cafe', 'coffee', 'bakery', 'tea'],
  parking: ['parking', 'parking_entrance', 'parking_space'],
  supermarket: ['supermarket', 'grocery', 'convenience', 'department_store', 'greengrocer', 'wholesale', 'general'],
  hospital: ['hospital', 'clinic', 'doctors', 'pharmacy', 'urgent_care'],
  hotel: ['hotel', 'motel', 'hostel', 'guest_house'],
  shopping: ['mall', 'department_store', 'supermarket', 'clothes', 'electronics', 'hardware', 'furniture'],
  gas_charging: ['charging_station'],
};

/** Expand a UI or OSM category key into the concrete OSM `cat` values it covers. */
export function categoryValuesFor(cat: string): string[] {
  const key = cat.trim().toLowerCase();
  if (!key) return [];
  const group = CATEGORY_GROUPS[key];
  return group ? [...group] : [key];
}

/** Categories representing streets, addresses, or admin regions rather than browsable POIs. */
export const NON_POI_CATEGORIES: ReadonlySet<string> = new Set([
  'street', 'address', 'house', 'place', 'city', 'town', 'village',
  'suburb', 'neighbourhood', 'hamlet', 'country', 'state', 'area', 'water',
]);

/** True when `cat` is a browsable POI category (not a street/address/admin entry). */
export function isPoiCategory(cat: string): boolean {
  const c = cat.trim().toLowerCase();
  return c.length > 0 && !NON_POI_CATEGORIES.has(c);
}

/** True when `entryCat` belongs to `selectedCat` (exact or grouped). */
export function matchesCategory(entryCat: string, selectedCat: string): boolean {
  const ec = entryCat.trim().toLowerCase();
  if (!ec) return false;
  return categoryValuesFor(selectedCat).includes(ec);
}
