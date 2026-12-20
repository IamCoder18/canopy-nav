package com.canopy.nav;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.util.concurrent.CopyOnWriteArraySet;

/**
 * Foreground location and turn-by-turn notification service for active navigation.
 *
 * Keeps GNSS updates alive when the screen locks or the driver switches apps,
 * updates the ongoing notification, and shares live guidance state with Android Auto.
 */
public class NavForegroundService extends Service {

    public static final String CHANNEL_ID = "canopy_nav";
    public static final int NOTIFICATION_ID = 4101;

    private static final String ACTION_START = "com.canopy.nav.action.NAV_START";
    private static final String ACTION_UPDATE = "com.canopy.nav.action.NAV_UPDATE";
    private static final String ACTION_STOP = "com.canopy.nav.action.NAV_STOP";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_BODY = "body";
    private static final String EXTRA_ETA = "eta";
    private static final String EXTRA_SEQ = "seq";

    private static final long GPS_PRIORITY_WINDOW_MS = 5_000L;

    public interface LocationCallback {
        void onLocation(double lat, double lon, float heading, float speed, float accuracy, long ts);
    }

    /** Shared navigation guidance state read by Android Auto and notification updates. */
    public static final class NavStateHolder {
        public static volatile String title = "";
        public static volatile String body = "";
        public static volatile String eta = "";
        public static volatile boolean active = false;

        private static final CopyOnWriteArraySet<Runnable> listeners = new CopyOnWriteArraySet<>();

        public static final class Snapshot {
            public final String title;
            public final String body;
            public final String eta;
            public final boolean active;

            Snapshot(String title, String body, String eta, boolean active) {
                this.title = title;
                this.body = body;
                this.eta = eta;
                this.active = active;
            }
        }

        private NavStateHolder() {}

        private static synchronized void updateState(String nextTitle, String nextBody, String nextEta, boolean isActive) {
            title = nextTitle != null ? nextTitle : "";
            body = nextBody != null ? nextBody : "";
            eta = nextEta != null ? nextEta : "";
            active = isActive;
        }

        public static void update(String nextTitle, String nextBody, String nextEta, boolean isActive) {
            updateState(nextTitle, nextBody, nextEta, isActive);
            notifyListeners();
        }

        public static void clear() {
            updateState("", "", "", false);
            notifyListeners();
        }

        public static synchronized Snapshot snapshot() {
            return new Snapshot(title, body, eta, active);
        }

        public static void addListener(Runnable listener) {
            if (listener != null) {
                listeners.add(listener);
            }
        }

        public static void removeListener(Runnable listener) {
            if (listener != null) {
                listeners.remove(listener);
            }
        }

        static void notifyListeners() {
            for (Runnable cb : listeners) {
                cb.run();
            }
        }
    }

    private static final Object SERVICE_LOCK = new Object();
    private static final CopyOnWriteArraySet<LocationCallback> locationCallbacks = new CopyOnWriteArraySet<>();
    private static boolean isRunning = false;
    private static boolean desiredActive = false;
    private static boolean stopPending = false;
    private static long stateSeq = 0L;
    private static long latestStartSeq = 0L;
    private static long lastDeliveredStartSeq = 0L;

    private LocationManager locationManager;
    private boolean locationUpdatesActive = false;
    private long lastGpsFixMs = 0L;

    private final LocationListener locationListener = new LocationListener() {
        @Override
        public void onLocationChanged(Location location) {
            if (location == null) {
                return;
            }
            long now = System.currentTimeMillis();
            String provider = location.getProvider();
            if (LocationManager.GPS_PROVIDER.equals(provider)) {
                lastGpsFixMs = now;
            } else if (LocationManager.NETWORK_PROVIDER.equals(provider)
                    && now - lastGpsFixMs < GPS_PRIORITY_WINDOW_MS) {
                return;
            }

            if (!locationCallbacks.isEmpty()) {
                double lat = location.getLatitude();
                double lon = location.getLongitude();
                float heading = location.hasBearing() ? location.getBearing() : 0f;
                float speed = location.hasSpeed() ? location.getSpeed() : 0f;
                float accuracy = location.hasAccuracy() ? location.getAccuracy() : 0f;
                long ts = location.getTime() > 0L ? location.getTime() : now;
                for (LocationCallback cb : locationCallbacks) {
                    cb.onLocation(lat, lon, heading, speed, accuracy, ts);
                }
            }
        }

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}

        @Override
        public void onProviderEnabled(String provider) {
            // GPS switched on mid-trip: register now instead of waiting for
            // the next start command (which may never come while updating).
            synchronized (SERVICE_LOCK) {
                if (desiredActive && !stopPending) startLocationUpdates();
            }
        }

        @Override
        public void onProviderDisabled(String provider) {}
    };

    public static void addLocationCallback(LocationCallback callback) {
        if (callback != null) {
            locationCallbacks.add(callback);
        }
    }

    public static void removeLocationCallback(LocationCallback callback) {
        if (callback != null) {
            locationCallbacks.remove(callback);
        }
    }

    /**
     * Request the service start. Returns false when the platform refused
     * (background-start restrictions are API 31+ `IllegalStateException`s,
     * not just `SecurityException`s) — a crash here takes the whole WebView
     * down with it, so the refusal is reported to the caller instead.
     */
    public static boolean start(Context context, String title, String body) {
        Context app = context.getApplicationContext();
        long seq;
        synchronized (SERVICE_LOCK) {
            seq = ++stateSeq;
            latestStartSeq = seq;
            desiredActive = true;
            stopPending = false;
            NavStateHolder.updateState(title, body, "", true);
        }
        NavStateHolder.notifyListeners();
        Intent intent = new Intent(app, NavForegroundService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_TITLE, title);
        intent.putExtra(EXTRA_BODY, body);
        intent.putExtra(EXTRA_SEQ, seq);
        try {
            ContextCompat.startForegroundService(app, intent);
            return true;
        } catch (Exception e) {
            synchronized (SERVICE_LOCK) {
                desiredActive = false;
                stopPending = false;
                isRunning = false;
                NavStateHolder.updateState("", "", "", false);
            }
            NavStateHolder.notifyListeners();
            return false;
        }
    }

    /** True when a start was requested and not stopped since. */
    public static boolean isDesiredActive() {
        synchronized (SERVICE_LOCK) {
            return desiredActive && !stopPending;
        }
    }

    /**
     * Re-drive location registration through an UPDATE start (idempotent):
     * call after a mid-trip permission grant or GPS enable so updates begin
     * without waiting for the next guidance change. Safe to call when the
     * service is not wanted — a no-op then.
     */
    public static void refreshLocationRegistration(Context context) {
        if (!isDesiredActive()) return;
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, NavForegroundService.class);
        intent.setAction(ACTION_UPDATE);
        try {
            ContextCompat.startForegroundService(app, intent);
        } catch (Exception ignored) {
            // Background-start refusal: the next regular update/START retries.
        }
    }

    public static void update(Context context, String title, String body) {
        Context app = context.getApplicationContext();
        boolean updated = false;
        synchronized (SERVICE_LOCK) {
            if (!desiredActive || stopPending) {
                return;
            }
            ++stateSeq;
            NavStateHolder.updateState(title, body, NavStateHolder.snapshot().eta, true);
            updated = true;
            if (isRunning) {
                ensureNotificationChannel(app);
                NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) {
                    nm.notify(NOTIFICATION_ID, buildNotification(app, title, body));
                }
            }
        }
        if (updated) {
            NavStateHolder.notifyListeners();
        }
    }

    public static void stop(Context context) {
        Context app = context.getApplicationContext();
        synchronized (SERVICE_LOCK) {
            ++stateSeq;
            desiredActive = false;
            stopPending = true;
            isRunning = false;
            NavStateHolder.updateState("", "", "", false);
        }
        NavStateHolder.notifyListeners();
        app.stopService(new Intent(app, NavForegroundService.class));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureNotificationChannel(this);
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        boolean shouldStop = false;
        boolean stateChanged = false;
        String title;
        String body;

        synchronized (SERVICE_LOCK) {
            if (intent != null && intent.hasExtra(EXTRA_SEQ)) {
                long seq = intent.getLongExtra(EXTRA_SEQ, -1L);
                if (seq > lastDeliveredStartSeq) {
                    lastDeliveredStartSeq = seq;
                }
            }

            if (ACTION_STOP.equals(action) || !desiredActive || stopPending) {
                shouldStop = true;
                isRunning = false;
                title = "Canopy Nav";
                body = "";
            } else {
                long intentSeq = intent != null ? intent.getLongExtra(EXTRA_SEQ, -1L) : -1L;
                boolean useIntentExtras = intentSeq < 0L || intentSeq >= stateSeq;
                NavStateHolder.Snapshot snap = NavStateHolder.snapshot();
                if (useIntentExtras) {
                    title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
                    body = intent != null ? intent.getStringExtra(EXTRA_BODY) : null;
                    String eta = intent != null ? intent.getStringExtra(EXTRA_ETA) : null;
                    if (title == null || title.isEmpty()) {
                        title = snap.title.isEmpty() ? "Canopy Nav" : snap.title;
                    }
                    if (body == null) {
                        body = snap.body;
                    }
                    if (eta == null) {
                        eta = snap.eta;
                    }
                    NavStateHolder.updateState(title, body, eta, true);
                    stateChanged = true;
                } else {
                    title = snap.title.isEmpty() ? "Canopy Nav" : snap.title;
                    body = snap.body;
                }
            }
        }
        if (stateChanged) {
            NavStateHolder.notifyListeners();
        }

        Notification notification = buildNotification(this, title, body);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (RuntimeException e) {
            // RuntimeException covers ForegroundServiceStartNotAllowedException
            // (API 31+) and friends: a refused start must stop the service,
            // not crash it.
            synchronized (SERVICE_LOCK) {
                isRunning = false;
                desiredActive = false;
                stopPending = false;
                NavStateHolder.updateState("", "", "", false);
            }
            NavStateHolder.notifyListeners();
            stopSelf();
            return START_NOT_STICKY;
        }

        if (shouldStop) {
            boolean stopNow;
            synchronized (SERVICE_LOCK) {
                stopNow = !desiredActive || stopPending;
                if (stopNow) {
                    isRunning = false;
                    stopLocationUpdates();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        stopForeground(STOP_FOREGROUND_REMOVE);
                    } else {
                        stopForeground(true);
                    }
                }
            }
            if (stopNow) {
                stopSelf(startId);
                return START_NOT_STICKY;
            }
        }

        synchronized (SERVICE_LOCK) {
            if (!desiredActive || stopPending) {
                isRunning = false;
                stopLocationUpdates();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            isRunning = true;
        }

        // Always (re)check registration, including on UPDATE: a permission
        // granted or GPS enabled mid-trip must take effect without a fresh
        // START. `startLocationUpdates` is a no-op when already registered
        // or still unpermitted.
        startLocationUpdates();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        boolean cleared = false;
        synchronized (SERVICE_LOCK) {
            isRunning = false;
            stopPending = false;
            stopLocationUpdates();
            boolean newerStartInFlight = desiredActive && latestStartSeq > lastDeliveredStartSeq;
            if (!newerStartInFlight) {
                desiredActive = false;
                NavStateHolder.updateState("", "", "", false);
                cleared = true;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        }
        if (cleared) {
            NavStateHolder.notifyListeners();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startLocationUpdates() {
        if (locationUpdatesActive || locationManager == null) {
            return;
        }
        boolean hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        boolean hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        if (!hasFine && !hasCoarse) {
            return;
        }

        boolean registered = false;
        try {
            if (hasFine && locationManager.getProvider(LocationManager.GPS_PROVIDER) != null) {
                locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER, 1000L, 0f, locationListener, Looper.getMainLooper());
                registered = true;
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
            // Fall through to network provider when available.
        }

        try {
            if (locationManager.getProvider(LocationManager.NETWORK_PROVIDER) != null) {
                locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER, 2000L, 0f, locationListener, Looper.getMainLooper());
                registered = true;
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
            // Device may omit network location provider.
        }

        locationUpdatesActive = registered;
    }

    private void stopLocationUpdates() {
        if (!locationUpdatesActive || locationManager == null) {
            return;
        }
        try {
            locationManager.removeUpdates(locationListener);
        } catch (SecurityException ignored) {
            // Nothing to clean up if permission was revoked.
        }
        locationUpdatesActive = false;
    }

    private static void ensureNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Navigation",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Turn-by-turn navigation guidance");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private static Notification buildNotification(Context context, String title, String body) {
        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(context, 0, launchIntent, piFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_directions)
                .setContentTitle(title != null && !title.isEmpty() ? title : "Canopy Nav")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(contentIntent);

        if (body != null && !body.isEmpty()) {
            builder.setContentText(body);
        }
        return builder.build();
    }
}
