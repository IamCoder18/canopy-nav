package com.canopy.nav;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;

import java.util.List;

/**
 * Manages transient navigation audio focus and optional Bluetooth SCO/HFP routing.
 */
public final class CanopyAudioHelper {

    private final AudioManager audioManager;
    private final AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
        // Guidance prompts are short transient utterances; ducking/loss is handled by the OS.
    };

    private AudioFocusRequest focusRequest;
    private boolean legacyFocusActive = false;
    private boolean scoActive = false;
    private boolean modeInCommunication = false;

    public CanopyAudioHelper(Context context) {
        this.audioManager = (AudioManager) context.getApplicationContext().getSystemService(Context.AUDIO_SERVICE);
    }

    public synchronized boolean requestAudioFocus(boolean bluetoothSco) {
        if (audioManager == null) {
            return false;
        }

        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioFocusRequest req = focusRequest;
            if (req == null) {
                AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build();
                AudioFocusRequest.Builder builder =
                        new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                                .setAudioAttributes(attrs)
                                .setOnAudioFocusChangeListener(focusListener);
                // setWillPauseWhenDucked exists only on API 29+; calling it
                // under an API 26 check is a NoSuchMethodError on API 26-28.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    builder.setWillPauseWhenDucked(false);
                }
                req = builder.build();
            }
            result = audioManager.requestAudioFocus(req);
            if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                this.focusRequest = req;
            }
        } else {
            int stream = bluetoothSco ? AudioManager.STREAM_VOICE_CALL : AudioManager.STREAM_MUSIC;
            result = audioManager.requestAudioFocus(
                    focusListener, stream, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            legacyFocusActive = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }

        if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            return false;
        }

        if (bluetoothSco) {
            enableBluetoothSco();
        } else if (scoActive || modeInCommunication) {
            disableBluetoothSco();
        }

        return true;
    }

    public synchronized void abandonAudioFocus() {
        if (audioManager == null) {
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (focusRequest != null) {
                audioManager.abandonAudioFocusRequest(focusRequest);
                focusRequest = null;
            }
        } else if (legacyFocusActive) {
            audioManager.abandonAudioFocus(focusListener);
            legacyFocusActive = false;
        }

        disableBluetoothSco();
    }

    private void enableBluetoothSco() {
        if (scoActive || audioManager == null) {
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
                for (AudioDeviceInfo device : devices) {
                    if (device.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                        // Communication-device selection requires communication
                        // mode first; selecting the device before setting the
                        // mode silently fails on some OEM stacks.
                        audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                        modeInCommunication = true;
                        if (audioManager.setCommunicationDevice(device)) {
                            scoActive = true;
                        } else {
                            audioManager.setMode(AudioManager.MODE_NORMAL);
                            modeInCommunication = false;
                        }
                        break;
                    }
                }
            } else if (audioManager.isBluetoothScoAvailableOffCall()) {
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                modeInCommunication = true;
                audioManager.startBluetoothSco();
                audioManager.setBluetoothScoOn(true);
                scoActive = true;
            }
        } catch (SecurityException | IllegalArgumentException | IllegalStateException ignored) {
            // Permission or BT stack unavailable; restore audio mode and continue over default output.
            if (modeInCommunication) {
                try {
                    audioManager.setMode(AudioManager.MODE_NORMAL);
                } catch (SecurityException | IllegalArgumentException | IllegalStateException ignored2) {
                    // Best-effort restore.
                }
                modeInCommunication = false;
            }
        }
    }

    private void disableBluetoothSco() {
        if (audioManager == null) {
            return;
        }
        if (scoActive) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    audioManager.clearCommunicationDevice();
                } else {
                    audioManager.setBluetoothScoOn(false);
                    audioManager.stopBluetoothSco();
                }
            } catch (SecurityException | IllegalArgumentException | IllegalStateException ignored) {
                // Best-effort teardown.
            } finally {
                scoActive = false;
            }
        }
        if (modeInCommunication) {
            try {
                audioManager.setMode(AudioManager.MODE_NORMAL);
            } catch (SecurityException | IllegalArgumentException | IllegalStateException ignored) {
                // Best-effort teardown.
            } finally {
                modeInCommunication = false;
            }
        }
    }
}
