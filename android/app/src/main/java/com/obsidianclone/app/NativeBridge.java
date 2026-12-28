package com.obsidianclone.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.widget.Toast;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/** Sends HTTP requests and saves files for the page; src/phone/native.ts says how it's asked. */
@CapacitorPlugin(name = "NativeBridge")
public class NativeBridge extends Plugin {

    private static final int CHUNK = 256 * 1024;

    private final ExecutorService threads = Executors.newCachedThreadPool();
    private final Handler main = new Handler(Looper.getMainLooper());
    // By request: those waiting for their body, those running, files being saved, and those stopped.
    private final Map<Integer, JSONObject> bodiless = new ConcurrentHashMap<>();
    private final Map<Integer, HttpURLConnection> connections = new ConcurrentHashMap<>();
    private final Map<Integer, OutputStream> files = new ConcurrentHashMap<>();
    private final Set<Integer> cancelled = ConcurrentHashMap.newKeySet();
    private ActivityResultLauncher<Intent> saveDialog;
    // The save whose dialog is open; 0 when none is, or when Android closed the app meanwhile.
    private int saving;
    private JavaScriptReplyProxy page;

    @Override
    public void load() {
        // Requests carry the cookies they're given, and keep none.
        CookieHandler.setDefault(null);
        saveDialog = bridge.registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), (result) -> {
            Intent data = result.getData();
            Uri file = data == null ? null : data.getData();
            if (saving != 0) picked(saving, file);
            else if (file != null) forgotten(file);
            saving = 0;
        });
        Uri local = Uri.parse(bridge.getLocalUrl());
        String origin = local.getScheme() + "://" + local.getAuthority();
        WebViewCompat.addWebMessageListener(bridge.getWebView(), "phoneNative", Set.of(origin), (view, message, from, isMainFrame, reply) -> {
            if (!isMainFrame) return;
            page = reply;
            if (message.getType() == WebMessageCompat.TYPE_ARRAY_BUFFER) received(message.getArrayBuffer());
            else asked(message.getData());
        });
    }

    private void asked(String message) {
        try {
            JSONObject ask = new JSONObject(message);
            int id = ask.getInt("id");
            switch (ask.getString("do")) {
                case "http":
                    if (ask.getBoolean("body")) bodiless.put(id, ask);
                    else threads.execute(() -> request(id, ask, null, 0));
                    break;
                case "save":
                    saving = id;
                    saveDialog.launch(
                        new Intent(Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType(ask.getString("mime"))
                            .putExtra(Intent.EXTRA_TITLE, ask.getString("name"))
                    );
                    break;
                case "done":
                    threads.execute(() -> close(id, true));
                    break;
                case "cancel":
                    cancel(id);
                    break;
            }
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }

    // Bytes for a request's body or a file being saved, after their id.
    private void received(byte[] framed) {
        int id = ByteBuffer.wrap(framed).order(ByteOrder.LITTLE_ENDIAN).getInt();
        JSONObject ask = bodiless.remove(id);
        if (ask != null) threads.execute(() -> request(id, ask, framed, 4));
        else threads.execute(() -> write(id, framed));
    }

    private void cancel(int id) {
        bodiless.remove(id);
        if (files.containsKey(id)) {
            threads.execute(() -> close(id, false));
            return;
        }
        cancelled.add(id);
        HttpURLConnection connection = connections.get(id);
        if (connection != null) threads.execute(connection::disconnect);
    }

    // --- HTTP ---

    private void request(int id, JSONObject ask, byte[] body, int from) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(ask.getString("url")).openConnection();
            connections.put(id, connection);
            if (cancelled.contains(id)) return;
            connection.setConnectTimeout(30_000);
            connection.setRequestMethod(ask.getString("method"));
            connection.setInstanceFollowRedirects(ask.getBoolean("follow"));
            connection.setUseCaches(false);
            JSONObject headers = ask.getJSONObject("headers");
            for (Iterator<String> names = headers.keys(); names.hasNext(); ) {
                String name = names.next();
                connection.setRequestProperty(name, headers.getString(name));
            }
            if (body != null) {
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length - from);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body, from, body.length - from);
                }
            }
            int status = connection.getResponseCode();
            JSONObject got = new JSONObject();
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                if (header.getKey() != null) got.put(header.getKey().toLowerCase(java.util.Locale.ROOT), String.join(", ", header.getValue()));
            }
            String text = connection.getResponseMessage();
            JSONObject head = new JSONObject().put("status", status).put("statusText", text == null ? "" : text);
            answer(id, "head", head.put("url", connection.getURL().toString()).put("headers", got));
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                byte[] chunk = new byte[CHUNK + 4];
                ByteBuffer.wrap(chunk).order(ByteOrder.LITTLE_ENDIAN).putInt(id);
                for (int n; in != null && (n = in.read(chunk, 4, CHUNK)) >= 0; ) {
                    byte[] framed = Arrays.copyOf(chunk, n + 4);
                    main.post(() -> page.postMessage(framed));
                }
            }
            answer(id, "end", true);
        } catch (Exception e) {
            if (!cancelled.contains(id)) answer(id, "error", describe(e));
        } finally {
            connections.remove(id);
            cancelled.remove(id);
            if (connection != null) connection.disconnect();
        }
    }

    // --- Saving files ---

    // Opens the file picked in the dialog; null when it was cancelled.
    private void picked(int id, Uri file) {
        if (file == null) {
            answer(id, "ack", false);
            return;
        }
        threads.execute(() -> {
            try {
                OutputStream out = getContext().getContentResolver().openOutputStream(file, "wt");
                if (out == null) throw new FileNotFoundException("The file can't be written");
                files.put(id, out);
                answer(id, "ack", true);
            } catch (Exception e) {
                answer(id, "error", describe(e));
            }
        });
    }

    // Removes the empty file made for a save that ended when Android closed the app.
    private void forgotten(Uri file) {
        Toast.makeText(getContext(), "Android closed the app to free memory, so the file wasn't saved. Try again.", Toast.LENGTH_LONG).show();
        threads.execute(() -> {
            try {
                DocumentsContract.deleteDocument(getContext().getContentResolver(), file);
            } catch (Exception e) {
                Logger.warn("NativeBridge", "The empty file couldn't be removed: " + describe(e));
            }
        });
    }

    private void write(int id, byte[] framed) {
        OutputStream out = files.get(id);
        if (out == null) return;
        try {
            out.write(framed, 4, framed.length - 4);
            answer(id, "ack", true);
        } catch (IOException e) {
            answer(id, "error", describe(e));
        }
    }

    private void close(int id, boolean tell) {
        OutputStream out = files.remove(id);
        try {
            if (out != null) out.close();
            if (tell) answer(id, "ack", true);
        } catch (IOException e) {
            if (tell) answer(id, "error", describe(e));
        }
    }

    // --- Answers ---

    private static String describe(Exception e) {
        return e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
    }

    private void answer(int id, String key, Object value) {
        try {
            String text = new JSONObject().put("id", id).put(key, value).toString();
            main.post(() -> page.postMessage(text));
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }
}
