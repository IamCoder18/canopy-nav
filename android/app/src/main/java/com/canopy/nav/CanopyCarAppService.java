package com.canopy.nav;

import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.car.app.CarAppService;
import androidx.car.app.CarContext;
import androidx.car.app.Screen;
import androidx.car.app.Session;
import androidx.car.app.model.Action;
import androidx.car.app.model.ActionStrip;
import androidx.car.app.model.MessageTemplate;
import androidx.car.app.model.Template;
import androidx.car.app.navigation.model.MessageInfo;
import androidx.car.app.navigation.model.NavigationTemplate;
import androidx.car.app.validation.HostValidator;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.LifecycleOwner;

/**
 * Android Auto entry point displaying Canopy's live turn-by-turn guidance state.
 */
public class CanopyCarAppService extends CarAppService {

    @NonNull
    @Override
    public HostValidator createHostValidator() {
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            return HostValidator.ALLOW_ALL_HOSTS_VALIDATOR;
        }
        return new HostValidator.Builder(getApplicationContext())
                .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
                .build();
    }

    @NonNull
    @Override
    public Session onCreateSession() {
        return new Session() {
            @NonNull
            @Override
            public Screen onCreateScreen(@NonNull Intent intent) {
                return new CanopyCarScreen(getCarContext());
            }
        };
    }

    private static final class CanopyCarScreen extends Screen implements DefaultLifecycleObserver {

        private final Handler mainHandler = new Handler(Looper.getMainLooper());
        private final Runnable stateObserver = () -> mainHandler.post(this::invalidate);

        CanopyCarScreen(@NonNull CarContext carContext) {
            super(carContext);
            getLifecycle().addObserver(this);
        }

        @Override
        public void onStart(@NonNull LifecycleOwner owner) {
            NavForegroundService.NavStateHolder.addListener(stateObserver);
            invalidate();
        }

        @Override
        public void onStop(@NonNull LifecycleOwner owner) {
            NavForegroundService.NavStateHolder.removeListener(stateObserver);
            mainHandler.removeCallbacksAndMessages(null);
        }

        @NonNull
        @Override
        public Template onGetTemplate() {
            NavForegroundService.NavStateHolder.Snapshot state = NavForegroundService.NavStateHolder.snapshot();

            Action refreshAction = new Action.Builder()
                    .setTitle("Refresh")
                    .setOnClickListener(this::invalidate)
                    .build();

            Action exitAction = new Action.Builder()
                    .setTitle("Exit")
                    .setOnClickListener(() -> getCarContext().finishCarApp())
                    .build();

            if (state.active) {
                String title = state.title.isEmpty() ? "Canopy Nav" : state.title;
                StringBuilder subtitle = new StringBuilder();
                if (!state.body.isEmpty()) {
                    subtitle.append(state.body);
                }
                if (!state.eta.isEmpty()) {
                    if (subtitle.length() > 0) {
                        subtitle.append(" • ");
                    }
                    subtitle.append(state.eta);
                }

                MessageInfo.Builder infoBuilder = new MessageInfo.Builder(title);
                if (subtitle.length() > 0) {
                    infoBuilder.setText(subtitle.toString());
                }

                ActionStrip actionStrip = new ActionStrip.Builder()
                        .addAction(refreshAction)
                        .addAction(exitAction)
                        .build();

                return new NavigationTemplate.Builder()
                        .setNavigationInfo(infoBuilder.build())
                        .setActionStrip(actionStrip)
                        .build();
            }

            return new MessageTemplate.Builder(
                    "Start navigation on your device to view live turn-by-turn guidance.")
                    .setTitle("Canopy Nav")
                    .setHeaderAction(Action.APP_ICON)
                    .addAction(refreshAction)
                    .addAction(exitAction)
                    .build();
        }
    }
}
