package io.github.frankekn.enil

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.SystemClock
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.getSystemService
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * The web page in a WebView, plus what a browser would have done for it:
 * picking files, saving downloads, the back key, links to other sites and
 * opening a chat from a notification (docs/android-shell-plan.zh-TW.md §7.2).
 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private var pendingFiles: ValueCallback<Array<Uri>>? = null

    private val pickFiles =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            pendingFiles?.onReceiveValue(pickedFiles(result.resultCode, result.data))
            pendingFiles = null
        }

    // Chrome hands back to an open modal <dialog> first (CloseWatcher); a
    // WebView leaves back to the app, so the app asks the page the same.
    // Then the page's history (an open chat is one entry), then the system.
    private val back = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            web.evaluateJavascript(CLOSE_DIALOG) { closed ->
                when {
                    closed == "true" -> Unit
                    web.canGoBack() -> web.goBack()
                    else -> {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        }
    }

    // The page is the app; JavaScript is the point.
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = Client()
            webChromeClient = Chrome()
            setDownloadListener { url, userAgent, disposition, mime, _ ->
                download(url, userAgent, disposition, mime)
            }
        }
        val frame = FrameLayout(this).apply { addView(web) }
        setContentView(frame)
        // targetSdk 36 draws under the bars and no longer resizes for the
        // keyboard; padding shrinks the page's viewport as a browser would, so
        // its ResizeObserver keeps the composer above the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val edges = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
            WindowInsetsCompat.CONSUMED
        }
        onBackPressedDispatcher.addCallback(this, back)
        web.loadUrl(chatUrl(BuildConfig.ORIGIN, intent.getStringExtra(EXTRA_CHAT)))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // A recreate() reads getIntent(): it must reopen this chat, not the first.
        setIntent(intent)
        val chat = intent.getStringExtra(EXTRA_CHAT) ?: return
        web.loadUrl(chatUrl(BuildConfig.ORIGIN, chat))
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
    }

    override fun onPause() {
        web.onPause()
        // Cookies reach the disk on a timer; a key typed just now must survive
        // the app being swiped away.
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        pendingFiles?.onReceiveValue(null)
        web.destroy()
        super.onDestroy()
    }

    private fun pickedFiles(code: Int, data: Intent?): Array<Uri>? {
        // The composer's input is `multiple`; parseResult reads only one.
        val clip = data?.clipData
        if (code != RESULT_OK || clip == null) {
            return WebChromeClient.FileChooserParams.parseResult(code, data)
        }
        return Array(clip.itemCount) { clip.getItemAt(it).uri }
    }

    // Without a listener WebView drops /api/file?download=1 without a word.
    private fun download(url: String, userAgent: String, disposition: String?, mime: String?) {
        if (!sameOrigin(BuildConfig.ORIGIN, url)) return
        val name = dispositionName(disposition) ?: URLUtil.guessFileName(url, disposition, mime)
        val request = DownloadManager.Request(url.toUri())
            .setTitle(name)
            .setMimeType(mime)
            .addRequestHeader("User-Agent", userAgent)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        // Signed in by Tailscale there is no cookie; with a key there is one.
        CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
        getSystemService<DownloadManager>()?.enqueue(request)
    }

    private fun openElsewhere(uri: Uri) {
        // Only web links; an intent:// from a message must not start an app.
        if (uri.scheme != "http" && uri.scheme != "https") return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // nothing on the phone opens it
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (sameOrigin(BuildConfig.ORIGIN, request.url.toString())) return false
            openElsewhere(request.url)
            return true
        }

        // A dead renderer takes this WebView with it; start over with a new one,
        // unless it crashed again within a minute: a page that crashes as it
        // loads would loop, so stop and say so.
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            val now = SystemClock.elapsedRealtime()
            if (detail.didCrash() && lastCrash != 0L && now - lastCrash < 60_000) {
                Toast.makeText(this@MainActivity, R.string.page_crashed, Toast.LENGTH_LONG).show()
                finish()
            } else {
                recreate()
            }
            if (detail.didCrash()) lastCrash = now
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            pendingFiles?.onReceiveValue(null)
            val intent = params.createIntent()
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            return try {
                pickFiles.launch(intent)
                pendingFiles = callback
                true
            } catch (_: ActivityNotFoundException) {
                pendingFiles = null
                false
            }
        }
    }

    companion object {
        /** The chat a notification opens; checked by chatUrl(). */
        const val EXTRA_CHAT = "chat"

        /**
         * Closes the topmost open dialog the way Esc would: its cancel
         * handler runs, and unless it took over, the dialog closes. Every
         * dialog in index.html is modal; a lasting non-modal one would need
         * leaving out here.
         */
        private const val CLOSE_DIALOG = """(() => {
            const dialog = [...document.querySelectorAll("dialog[open]")].pop();
            if (!dialog) return false;
            if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
            return true;
        })()"""

        /** elapsedRealtime of the last renderer crash in this process. */
        private var lastCrash = 0L
    }
}
