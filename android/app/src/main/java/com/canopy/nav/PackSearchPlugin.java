package com.canopy.nav;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.locks.ReentrantReadWriteLock;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native SQLite FTS4 + spatial grid reader for pre-built `search.sqlite` pack indexes.
 * Uses only Android's built-in SQLiteDatabase (API 23-35) with zero FTS5/R-Tree
 * dependencies and avoids loading multi-hundred-thousand-entry gazetteers into JS heap.
 */
@CapacitorPlugin(name = "PackSearch")
public class PackSearchPlugin extends Plugin {
    private static final String TAG = "PackSearch";
    private static final String ID_RE = "^[a-zA-Z0-9_-]{1,128}$";
    private static final double R_EARTH_M = 6371008.8;

    private static final class DbEntry {
        final SQLiteDatabase db;
        final ReentrantReadWriteLock lock = new ReentrantReadWriteLock();
        volatile boolean closed = false;
        String[] vocabToks = null;
        int[] vocabLens = null;
        int[] vocabMasks = null;

        DbEntry(SQLiteDatabase db) {
            this.db = db;
        }

        synchronized void ensureVocab() {
            if (vocabToks != null || closed) return;
            List<String> toks = new ArrayList<>();
            List<Integer> lens = new ArrayList<>();
            List<Integer> masks = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT tok, len, mask FROM vocab", null)) {
                while (c.moveToNext()) {
                    toks.add(c.getString(0));
                    lens.add(c.getInt(1));
                    masks.add(c.getInt(2));
                }
            }
            vocabToks = toks.toArray(new String[0]);
            vocabLens = new int[lens.size()];
            vocabMasks = new int[masks.size()];
            for (int i = 0; i < lens.size(); i++) {
                vocabLens[i] = lens.get(i);
                vocabMasks[i] = masks.get(i);
            }
        }
    }

    private static final String SELECT_COLS =
            "p.rowid, p.osm_id, p.name, p.type, p.osm, p.cat, p.lat, p.lon, p.importance, "
                    + "p.city, p.state, p.country, p.suburb, p.postcode, p.street, p.house, "
                    + "p.brand, p.branch, p.cuisine, p.alt";

    private final ConcurrentHashMap<String, DbEntry> dbs = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private volatile boolean destroyed = false;

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        executor.shutdownNow();
        for (Map.Entry<String, DbEntry> e : dbs.entrySet()) {
            closeEntry(e.getValue());
        }
        dbs.clear();
        super.handleOnDestroy();
    }

    private void closeEntry(DbEntry entry) {
        if (entry == null) return;
        entry.lock.writeLock().lock();
        try {
            if (!entry.closed) {
                entry.closed = true;
                entry.vocabToks = null;
                entry.vocabLens = null;
                entry.vocabMasks = null;
                entry.db.close();
            }
        } catch (Exception ignored) {
            // Best-effort close on shutdown/removal.
        } finally {
            entry.lock.writeLock().unlock();
        }
    }

    private File resolveDbFile(String id) throws Exception {
        if (id == null || !id.matches(ID_RE)) {
            throw new IllegalArgumentException("Invalid region id");
        }
        File base = new File(getContext().getFilesDir(), "canopy-bundles");
        File target = new File(new File(base, id), "search.sqlite");
        String baseCanon = base.getCanonicalPath() + File.separator;
        String targetCanon = target.getCanonicalPath();
        if (!targetCanon.startsWith(baseCanon)) {
            throw new IllegalArgumentException("Invalid region path");
        }
        return target;
    }

    private DbEntry acquireOrOpen(String id) throws Exception {
        DbEntry existing = dbs.get(id);
        if (existing != null && !existing.closed) {
            return existing;
        }
        File dbFile = resolveDbFile(id);
        if (!dbFile.isFile()) {
            return null;
        }
        SQLiteDatabase sql = SQLiteDatabase.openDatabase(
                dbFile.getAbsolutePath(),
                null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS);
        DbEntry created = new DbEntry(sql);
        DbEntry prev = dbs.putIfAbsent(id, created);
        if (prev != null && !prev.closed) {
            closeEntry(created);
            return prev;
        }
        return created;
    }

    private void runAsync(PluginCall call, Runnable task) {
        if (destroyed || executor.isShutdown()) {
            call.reject("Plugin destroyed");
            return;
        }
        try {
            executor.execute(task);
        } catch (RejectedExecutionException e) {
            call.reject("Search executor rejected task", e);
        }
    }

    @PluginMethod
    public void openIndex(PluginCall call) {
        final String id = call.getString("id", "");
        runAsync(call, () -> {
            DbEntry entry = null;
            try {
                File dbFile = resolveDbFile(id);
                if (!dbFile.isFile()) {
                    call.reject("search.sqlite not found");
                    return;
                }
                DbEntry prev = dbs.remove(id);
                closeEntry(prev);
                SQLiteDatabase sql = SQLiteDatabase.openDatabase(
                        dbFile.getAbsolutePath(),
                        null,
                        SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS);
                entry = new DbEntry(sql);
                long count = 0;
                try (Cursor c = sql.rawQuery("SELECT COUNT(*) FROM places", null)) {
                    if (c.moveToFirst()) count = c.getLong(0);
                }
                dbs.put(id, entry);
                entry = null; // ownership transferred to the registry
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("entries", count);
                call.resolve(res);
            } catch (Exception e) {
                // Close the just-opened DB on the failure path: leaving it
                // registered nowhere and unclosed leaks the handle per retry.
                closeEntry(entry);
                call.reject("Could not open search index", e);
            }
        });
    }

    @PluginMethod
    public void closeIndex(PluginCall call) {
        final String id = call.getString("id", "");
        runAsync(call, () -> {
            DbEntry prev = id != null ? dbs.remove(id) : null;
            closeEntry(prev);
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void searchCandidates(PluginCall call) {
        final String id = call.getString("id", "");
        final List<String> tokens = sanitizeTokenArray(call.getArray("tokens"));
        final List<String> requiredTokens = sanitizeTokenArray(call.getArray("requiredTokens"));
        final Double latObj = call.getDouble("lat");
        final Double lonObj = call.getDouble("lon");
        final int limit = Math.max(1, Math.min(100, call.getInt("limit", 24)));

        runAsync(call, () -> {
            try {
                DbEntry entry = acquireOrOpen(id);
                if (entry == null || tokens.isEmpty()) {
                    JSObject res = new JSObject();
                    res.put("entries", new JSArray());
                    call.resolve(res);
                    return;
                }
                entry.lock.readLock().lock();
                try {
                    if (entry.closed) {
                        JSObject res = new JSObject();
                        res.put("entries", new JSArray());
                        call.resolve(res);
                        return;
                    }
                    Map<Long, JSObject> byRowid = new LinkedHashMap<>();
                    boolean hasNear = latObj != null && lonObj != null
                            && Double.isFinite(latObj) && Double.isFinite(lonObj);
                    long gx0 = 0, gy0 = 0, rx = 12, ry = 12;
                    if (hasNear) {
                        gx0 = (long) Math.floor(lonObj * 20.0);
                        gy0 = (long) Math.floor(latObj * 20.0);
                        rx = Math.min(40L, Math.max(12L, Math.round(12.0 / Math.max(0.2, Math.cos(Math.toRadians(latObj))))));
                        ry = 12L;
                    }

                    String mainQuery = buildFtsPrefixQuery(tokens);
                    if (hasNear) {
                        runFtsQuery(entry.db, mainQuery, true, gy0 - ry, gy0 + ry, gx0 - rx, gx0 + rx, 400, byRowid);
                    }
                    runFtsQuery(entry.db, mainQuery, false, 0, 0, 0, 0, 300, byRowid);

                    if (!requiredTokens.isEmpty() && !requiredTokens.equals(tokens)) {
                        String reqQuery = buildFtsPrefixQuery(requiredTokens);
                        if (hasNear) {
                            runFtsQuery(entry.db, reqQuery, true, gy0 - ry, gy0 + ry, gx0 - rx, gx0 + rx, 300, byRowid);
                        }
                        runFtsQuery(entry.db, reqQuery, false, 0, 0, 0, 0, 200, byRowid);
                    }

                    // Fuzzy fallback via lazy in-memory vocab + 28-bit char-mask filter.
                    List<String> fuzzyBase = !requiredTokens.isEmpty() ? requiredTokens : tokens;
                    if (byRowid.size() < limit && !fuzzyBase.isEmpty() && fuzzyBase.size() <= 4) {
                        entry.ensureVocab();
                        List<List<String>> perTokenVariants = new ArrayList<>();
                        boolean anyExpanded = false;
                        for (String qt : fuzzyBase) {
                            int tol = fuzzyTolerance(qt.length());
                            List<String> variants = new ArrayList<>();
                            if (tol > 0 && hasExactOrPrefixFts(entry.db, qt + "*")) {
                                variants.add(qt);
                            } else if (tol > 0) {
                                variants.addAll(findFuzzyVocabMatches(entry, qt, tol, 4));
                                if (!variants.isEmpty()) anyExpanded = true;
                                else variants.add(qt);
                            } else {
                                variants.add(qt);
                            }
                            perTokenVariants.add(variants);
                        }
                        if (anyExpanded) {
                            List<List<String>> combos = buildQueryCombos(perTokenVariants, 8);
                            for (List<String> combo : combos) {
                                String fq = buildFtsPrefixQuery(combo);
                                if (hasNear) {
                                    runFtsQuery(entry.db, fq, true, gy0 - ry, gy0 + ry, gx0 - rx, gx0 + rx, 150, byRowid);
                                }
                                runFtsQuery(entry.db, fq, false, 0, 0, 0, 0, 120, byRowid);
                            }
                        }
                    }

                    JSArray out = new JSArray();
                    for (JSObject row : byRowid.values()) {
                        out.put(row);
                    }
                    JSObject res = new JSObject();
                    res.put("entries", out);
                    call.resolve(res);
                } finally {
                    entry.lock.readLock().unlock();
                }
            } catch (Exception e) {
                Log.w(TAG, "searchCandidates failed", e);
                call.reject("Search query failed", e);
            }
        });
    }

    @PluginMethod
    public void browseCategory(PluginCall call) {
        final String id = call.getString("id", "");
        final List<String> cats = sanitizeCatArray(call.getArray("cats"));
        final double lat = call.getDouble("lat", 0.0);
        final double lon = call.getDouble("lon", 0.0);
        final int limit = Math.max(1, Math.min(100, call.getInt("limit", 25)));

        runAsync(call, () -> {
            try {
                DbEntry entry = acquireOrOpen(id);
                if (entry == null || cats.isEmpty()) {
                    JSObject res = new JSObject();
                    res.put("entries", new JSArray());
                    call.resolve(res);
                    return;
                }
                entry.lock.readLock().lock();
                try {
                    if (entry.closed) {
                        JSObject res = new JSObject();
                        res.put("entries", new JSArray());
                        call.resolve(res);
                        return;
                    }
                    StringBuilder placeholders = new StringBuilder();
                    for (int i = 0; i < cats.size(); i++) {
                        if (i > 0) placeholders.append(',');
                        placeholders.append('?');
                    }
                    long gx0 = (long) Math.floor(lon * 20.0);
                    long gy0 = (long) Math.floor(lat * 20.0);
                    double cosLat = Math.max(0.2, Math.cos(Math.toRadians(lat)));
                    Map<Long, CandidateDist> collected = new LinkedHashMap<>();
                    int[] radii = new int[] { 2, 6, 18, 60 };
                    for (int r : radii) {
                        long rx = Math.max(r, Math.round(r / cosLat));
                        String sql = "SELECT " + SELECT_COLS + " FROM places p WHERE p.cat IN (" + placeholders + ") "
                                + "AND p.gy BETWEEN ? AND ? AND p.gx BETWEEN ? AND ? LIMIT " + (limit * 8);
                        String[] args = new String[cats.size() + 4];
                        for (int i = 0; i < cats.size(); i++) args[i] = cats.get(i);
                        args[cats.size()] = String.valueOf(gy0 - r);
                        args[cats.size() + 1] = String.valueOf(gy0 + r);
                        args[cats.size() + 2] = String.valueOf(gx0 - rx);
                        args[cats.size() + 3] = String.valueOf(gx0 + rx);
                        try (Cursor c = entry.db.rawQuery(sql, args)) {
                            while (c.moveToNext()) {
                                long rowid = c.getLong(0);
                                if (!collected.containsKey(rowid)) {
                                    JSObject obj = cursorToGazEntry(c);
                                    double d = haversineM(lon, lat, c.getDouble(7), c.getDouble(6));
                                    collected.put(rowid, new CandidateDist(obj, d));
                                }
                            }
                        }
                        if (collected.size() >= limit * 3) break;
                    }
                    if (collected.isEmpty()) {
                        String sql = "SELECT " + SELECT_COLS + " FROM places p WHERE p.cat IN (" + placeholders
                                + ") ORDER BY p.importance DESC LIMIT 100";
                        String[] args = cats.toArray(new String[0]);
                        try (Cursor c = entry.db.rawQuery(sql, args)) {
                            while (c.moveToNext()) {
                                long rowid = c.getLong(0);
                                if (!collected.containsKey(rowid)) {
                                    JSObject obj = cursorToGazEntry(c);
                                    double d = haversineM(lon, lat, c.getDouble(7), c.getDouble(6));
                                    collected.put(rowid, new CandidateDist(obj, d));
                                }
                            }
                        }
                    }
                    List<CandidateDist> sorted = new ArrayList<>(collected.values());
                    sorted.sort(Comparator.comparingDouble(a -> a.distM));
                    JSArray out = new JSArray();
                    int n = Math.min(limit, sorted.size());
                    for (int i = 0; i < n; i++) {
                        out.put(sorted.get(i).entry);
                    }
                    JSObject res = new JSObject();
                    res.put("entries", out);
                    call.resolve(res);
                } finally {
                    entry.lock.readLock().unlock();
                }
            } catch (Exception e) {
                call.reject("Category browse failed", e);
            }
        });
    }

    @PluginMethod
    public void reverseGeocode(PluginCall call) {
        final String id = call.getString("id", "");
        final double lat = call.getDouble("lat", Double.NaN);
        final double lon = call.getDouble("lon", Double.NaN);
        final double maxDistM = call.getDouble("maxDistM", 1500.0);

        runAsync(call, () -> {
            try {
                if (!Double.isFinite(lat) || !Double.isFinite(lon) || !Double.isFinite(maxDistM) || maxDistM < 0) {
                    JSObject res = new JSObject();
                    res.put("result", JSONObject.NULL);
                    call.resolve(res);
                    return;
                }
                DbEntry entry = acquireOrOpen(id);
                if (entry == null) {
                    JSObject res = new JSObject();
                    res.put("result", JSONObject.NULL);
                    call.resolve(res);
                    return;
                }
                entry.lock.readLock().lock();
                try {
                    if (entry.closed) {
                        JSObject res = new JSObject();
                        res.put("result", JSONObject.NULL);
                        call.resolve(res);
                        return;
                    }
                    long gx0 = (long) Math.floor(lon * 20.0);
                    long gy0 = (long) Math.floor(lat * 20.0);
                    double cosLat = Math.max(0.1, Math.cos(Math.toRadians(lat)));
                    long ry = Math.max(1L, (long) Math.ceil(maxDistM / 5500.0));
                    long rx = Math.max(1L, (long) Math.ceil(maxDistM / (5500.0 * cosLat)));
                    String sql = "SELECT " + SELECT_COLS
                            + " FROM places p WHERE p.gy BETWEEN ? AND ? AND p.gx BETWEEN ? AND ?";
                    String[] args = new String[] {
                            String.valueOf(gy0 - ry),
                            String.valueOf(gy0 + ry),
                            String.valueOf(gx0 - rx),
                            String.valueOf(gx0 + rx)
                    };
                    JSObject bestEntry = null;
                    double bestScore = Double.POSITIVE_INFINITY;
                    double bestDist = Double.POSITIVE_INFINITY;
                    double bestRank = -1.0;

                    try (Cursor c = entry.db.rawQuery(sql, args)) {
                        while (c.moveToNext()) {
                            double eLat = c.getDouble(6);
                            double eLon = c.getDouble(7);
                            double dist = haversineM(lon, lat, eLon, eLat);
                            if (dist > maxDistM) continue;
                            double rank = Math.max(0.0, Math.min(100.0, c.getDouble(8) * 100.0));
                            double score = dist - rank * 0.2;
                            if (bestEntry == null
                                    || score < bestScore
                                    || (score == bestScore && (dist < bestDist || (dist == bestDist && rank > bestRank)))) {
                                bestEntry = cursorToGazEntry(c);
                                bestScore = score;
                                bestDist = dist;
                                bestRank = rank;
                            }
                        }
                    }
                    JSObject res = new JSObject();
                    if (bestEntry != null) {
                        JSObject hit = new JSObject();
                        hit.put("entry", bestEntry);
                        hit.put("distM", bestDist);
                        res.put("result", hit);
                    } else {
                        res.put("result", JSONObject.NULL);
                    }
                    call.resolve(res);
                } finally {
                    entry.lock.readLock().unlock();
                }
            } catch (Exception e) {
                call.reject("Reverse geocode failed", e);
            }
        });
    }

    @PluginMethod
    public void topCategories(PluginCall call) {
        final String id = call.getString("id", "");
        final int limit = Math.max(1, Math.min(32, call.getInt("limit", 16)));
        runAsync(call, () -> {
            try {
                DbEntry entry = acquireOrOpen(id);
                if (entry == null) {
                    JSObject res = new JSObject();
                    res.put("categories", new JSArray());
                    call.resolve(res);
                    return;
                }
                entry.lock.readLock().lock();
                try {
                    if (entry.closed) {
                        JSObject res = new JSObject();
                        res.put("categories", new JSArray());
                        call.resolve(res);
                        return;
                    }
                    String sql = "SELECT cat, COUNT(*) AS cnt FROM places "
                            + "WHERE cat NOT IN ('street','address','place','city','town','village','suburb','neighbourhood','hamlet','country','state','area','water') "
                            + "GROUP BY cat ORDER BY cnt DESC LIMIT ?";
                    JSArray out = new JSArray();
                    try (Cursor c = entry.db.rawQuery(sql, new String[] { String.valueOf(limit) })) {
                        while (c.moveToNext()) {
                            JSObject item = new JSObject();
                            item.put("cat", c.getString(0));
                            item.put("count", c.getLong(1));
                            out.put(item);
                        }
                    }
                    JSObject res = new JSObject();
                    res.put("categories", out);
                    call.resolve(res);
                } finally {
                    entry.lock.readLock().unlock();
                }
            } catch (Exception e) {
                call.reject("topCategories failed", e);
            }
        });
    }

    @PluginMethod
    public void suggestName(PluginCall call) {
        final String id = call.getString("id", "");
        final List<String> tokens = sanitizeTokenArray(call.getArray("tokens"));
        final String queryFolded = call.getString("query", "").trim().toLowerCase(Locale.ROOT);
        final double lat = call.getDouble("lat", Double.NaN);
        final double lon = call.getDouble("lon", Double.NaN);

        runAsync(call, () -> {
            try {
                DbEntry entry = acquireOrOpen(id);
                if (entry == null || tokens.isEmpty() || queryFolded.length() < 3) {
                    JSObject res = new JSObject();
                    res.put("name", JSONObject.NULL);
                    call.resolve(res);
                    return;
                }
                entry.lock.readLock().lock();
                try {
                    if (entry.closed) {
                        JSObject res = new JSObject();
                        res.put("name", JSONObject.NULL);
                        call.resolve(res);
                        return;
                    }
                    entry.ensureVocab();
                    List<List<String>> perTok = new ArrayList<>();
                    for (String qt : tokens) {
                        int tol = Math.max(1, fuzzyTolerance(qt.length()));
                        List<String> matches = findFuzzyVocabMatches(entry, qt, tol, 3);
                        if (matches.isEmpty()) matches.add(qt);
                        perTok.add(matches);
                    }
                    List<List<String>> combos = buildQueryCombos(perTok, 6);
                    Map<Long, JSObject> candidates = new LinkedHashMap<>();
                    for (List<String> combo : combos) {
                        runFtsQuery(entry.db, buildFtsPrefixQuery(combo), false, 0, 0, 0, 0, 40, candidates);
                    }
                    int maxTol = fuzzyTolerance(queryFolded.length()) + (queryFolded.length() >= 8 ? 1 : 0);
                    String bestName = null;
                    int bestDist = Integer.MAX_VALUE;
                    double bestRank = -1.0;
                    double bestGeoDist = Double.POSITIVE_INFINITY;
                    boolean hasNear = Double.isFinite(lat) && Double.isFinite(lon);

                    for (JSObject row : candidates.values()) {
                        String name = row.optString("name", "");
                        String folded = foldSimple(name);
                        if (Math.abs(folded.length() - queryFolded.length()) > maxTol) continue;
                        int d = editDistance(queryFolded, folded, maxTol);
                        if (d > maxTol) continue;
                        double rank = row.optDouble("rank", 0.0);
                        double geoDist = hasNear
                                ? haversineM(lon, lat, row.optDouble("lon", 0.0), row.optDouble("lat", 0.0))
                                : 0.0;
                        if (bestName == null
                                || d < bestDist
                                || (d == bestDist && rank > bestRank)
                                || (d == bestDist && rank == bestRank && geoDist < bestGeoDist)) {
                            bestName = name;
                            bestDist = d;
                            bestRank = rank;
                            bestGeoDist = geoDist;
                        }
                    }
                    JSObject res = new JSObject();
                    res.put("name", bestName != null ? bestName : JSONObject.NULL);
                    call.resolve(res);
                } finally {
                    entry.lock.readLock().unlock();
                }
            } catch (Exception e) {
                call.reject("suggestName failed", e);
            }
        });
    }

    private static final class CandidateDist {
        final JSObject entry;
        final double distM;

        CandidateDist(JSObject entry, double distM) {
            this.entry = entry;
            this.distM = distM;
        }
    }

    private static boolean hasExactOrPrefixFts(SQLiteDatabase db, String ftsExpr) {
        try (Cursor c = db.rawQuery(
                "SELECT docid FROM places_fts WHERE search_text MATCH ? LIMIT 1",
                new String[] { ftsExpr })) {
            return c.moveToFirst();
        }
    }

    private static void runFtsQuery(
            SQLiteDatabase db,
            String ftsExpr,
            boolean useWindow,
            long gyMin,
            long gyMax,
            long gxMin,
            long gxMax,
            int limit,
            Map<Long, JSObject> out) {
        if (ftsExpr.isEmpty()) return;
        String sql;
        String[] args;
        if (useWindow) {
            sql = "SELECT " + SELECT_COLS
                    + " FROM places_fts f JOIN places p ON p.rowid = f.docid "
                    + "WHERE f.search_text MATCH ? AND p.gy BETWEEN ? AND ? AND p.gx BETWEEN ? AND ? LIMIT ?";
            args = new String[] {
                    ftsExpr,
                    String.valueOf(gyMin),
                    String.valueOf(gyMax),
                    String.valueOf(gxMin),
                    String.valueOf(gxMax),
                    String.valueOf(limit)
            };
        } else {
            sql = "SELECT " + SELECT_COLS
                    + " FROM places_fts f JOIN places p ON p.rowid = f.docid "
                    + "WHERE f.search_text MATCH ? LIMIT ?";
            args = new String[] { ftsExpr, String.valueOf(limit) };
        }
        try (Cursor c = db.rawQuery(sql, args)) {
            while (c.moveToNext()) {
                long rowid = c.getLong(0);
                if (!out.containsKey(rowid)) {
                    out.put(rowid, cursorToGazEntry(c));
                }
            }
        }
    }

    private static JSObject cursorToGazEntry(Cursor c) {
        JSObject obj = new JSObject();
        putOptString(obj, "id", c, 1);
        obj.put("name", c.getString(2));
        obj.put("type", c.getString(3));
        obj.put("osm", c.getString(4));
        obj.put("cat", c.getString(5));
        obj.put("lat", c.getDouble(6));
        obj.put("lon", c.getDouble(7));
        double imp = c.getDouble(8);
        obj.put("importance", imp);
        obj.put("rank", Math.max(0.0, Math.min(1.0, imp)) * 100.0);
        putOptString(obj, "city", c, 9);
        putOptString(obj, "state", c, 10);
        putOptString(obj, "country", c, 11);
        putOptString(obj, "suburb", c, 12);
        putOptString(obj, "postcode", c, 13);
        putOptString(obj, "street", c, 14);
        putOptString(obj, "house", c, 15);
        putOptString(obj, "brand", c, 16);
        putOptString(obj, "branch", c, 17);
        putOptString(obj, "cuisine", c, 18);
        if (!c.isNull(19)) {
            String rawAlt = c.getString(19);
            if (rawAlt != null && !rawAlt.isEmpty()) {
                try {
                    obj.put("alt", new JSONArray(rawAlt));
                } catch (Exception ignored) {
                    obj.put("alt", new JSArray());
                }
            } else {
                obj.put("alt", new JSArray());
            }
        } else {
            obj.put("alt", new JSArray());
        }
        return obj;
    }

    private static void putOptString(JSObject obj, String key, Cursor c, int idx) {
        if (!c.isNull(idx)) {
            String v = c.getString(idx);
            if (v != null && !v.isEmpty()) {
                obj.put(key, v);
            }
        }
    }

    private static List<String> sanitizeTokenArray(JSArray arr) {
        List<String> out = new ArrayList<>();
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            String raw = arr.optString(i, "");
            StringBuilder sb = new StringBuilder(raw.length());
            for (int j = 0; j < raw.length(); j++) {
                char ch = raw.charAt(j);
                if (Character.isLetterOrDigit(ch)) {
                    sb.append(Character.toLowerCase(ch));
                }
            }
            if (sb.length() > 0) out.add(sb.toString());
        }
        return out;
    }

    private static List<String> sanitizeCatArray(JSArray arr) {
        List<String> out = new ArrayList<>();
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            String raw = arr.optString(i, "").trim().toLowerCase(Locale.ROOT);
            if (!raw.isEmpty() && raw.matches("^[a-z0-9_:-]{1,64}$")) {
                out.add(raw);
            }
        }
        return out;
    }

    private static String buildFtsPrefixQuery(List<String> tokens) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < tokens.size(); i++) {
            if (i > 0) sb.append(' ');
            sb.append(tokens.get(i)).append('*');
        }
        return sb.toString();
    }

    private static List<List<String>> buildQueryCombos(List<List<String>> perToken, int maxCombos) {
        List<List<String>> acc = new ArrayList<>();
        acc.add(new ArrayList<>());
        for (List<String> variants : perToken) {
            List<List<String>> next = new ArrayList<>();
            for (List<String> prefix : acc) {
                for (String v : variants) {
                    List<String> copy = new ArrayList<>(prefix);
                    copy.add(v);
                    next.add(copy);
                    if (next.size() >= maxCombos) break;
                }
                if (next.size() >= maxCombos) break;
            }
            acc = next;
        }
        return acc;
    }

    private static List<String> findFuzzyVocabMatches(DbEntry entry, String qt, int tol, int maxOut) {
        String[] toks = entry.vocabToks;
        int[] lens = entry.vocabLens;
        int[] masks = entry.vocabMasks;
        if (toks == null || lens == null || masks == null) return new ArrayList<>();
        int qLen = qt.length();
        int qMask = charMask(qt);
        List<String> best = new ArrayList<>();
        List<Integer> bestDist = new ArrayList<>();
        for (int i = 0; i < toks.length; i++) {
            int vLen = lens[i];
            if (Math.abs(vLen - qLen) > tol) continue;
            int vMask = masks[i];
            if (Integer.bitCount(qMask & ~vMask) > tol || Integer.bitCount(vMask & ~qMask) > tol) {
                continue;
            }
            String vt = toks[i];
            int d = editDistance(qt, vt, tol);
            if (d <= tol) {
                int pos = best.size();
                for (int k = 0; k < best.size(); k++) {
                    if (d < bestDist.get(k)) {
                        pos = k;
                        break;
                    }
                }
                best.add(pos, vt);
                bestDist.add(pos, d);
                if (best.size() > maxOut) {
                    best.remove(best.size() - 1);
                    bestDist.remove(bestDist.size() - 1);
                }
            }
        }
        return best;
    }

    private static int fuzzyTolerance(int len) {
        return len <= 3 ? 0 : (len <= 5 ? 1 : 2);
    }

    private static int charMask(String s) {
        int m = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= 'a' && c <= 'z') m |= 1 << (c - 'a');
            else if (c >= '0' && c <= '9') m |= 1 << 26;
            else m |= 1 << 27;
        }
        return m;
    }

    private static int editDistance(String a, String b, int max) {
        if (a.equals(b)) return 0;
        int m = a.length();
        int n = b.length();
        if (Math.abs(m - n) > max) return max + 1;
        int[] prev2 = new int[n + 1];
        int[] prev = new int[n + 1];
        int[] cur = new int[n + 1];
        for (int j = 0; j <= n; j++) prev[j] = j;
        for (int i = 1; i <= m; i++) {
            cur[0] = i;
            for (int j = 1; j <= n; j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
                int v = Math.min(Math.min(prev[j] + 1, cur[j - 1] + 1), prev[j - 1] + cost);
                if (i > 1 && j > 1 && a.charAt(i - 1) == b.charAt(j - 2) && a.charAt(i - 2) == b.charAt(j - 1)) {
                    v = Math.min(v, prev2[j - 2] + 1);
                }
                cur[j] = v;
            }
            int[] tmp = prev2;
            prev2 = prev;
            prev = cur;
            cur = tmp;
        }
        return Math.min(prev[n], max + 1);
    }

    private static String foldSimple(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        boolean prevSpace = true;
        for (int i = 0; i < s.length(); i++) {
            char ch = Character.toLowerCase(s.charAt(i));
            if (ch == '\'' || ch == '\u2019' || ch == '\u02bc') continue;
            if (ch == '&') {
                if (!prevSpace) sb.append(' ');
                sb.append("and ");
                prevSpace = true;
                continue;
            }
            if (Character.isLetterOrDigit(ch)) {
                sb.append(ch);
                prevSpace = false;
            } else if (!prevSpace) {
                sb.append(' ');
                prevSpace = true;
            }
        }
        if (sb.length() > 0 && sb.charAt(sb.length() - 1) == ' ') {
            sb.setLength(sb.length() - 1);
        }
        return sb.toString();
    }

    private static double haversineM(double lon1, double lat1, double lon2, double lat2) {
        double toRad = Math.PI / 180.0;
        double dLat = (lat2 - lat1) * toRad;
        double dLon = (lon2 - lon1) * toRad;
        double a = Math.pow(Math.sin(dLat / 2.0), 2)
                + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.pow(Math.sin(dLon / 2.0), 2);
        return 2.0 * R_EARTH_M * Math.asin(Math.min(1.0, Math.sqrt(a)));
    }
}
