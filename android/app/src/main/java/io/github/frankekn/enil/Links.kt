package io.github.frankekn.enil

import java.net.URI
import java.net.URLDecoder

/** The same chat id shape the page accepts for `?chat=` (app.js). */
private val CHAT_ID = Regex("^[A-Za-z0-9_-]{1,128}$")

/** The page URL that opens `chat`, or the plain page when the id is not one. */
fun chatUrl(origin: String, chat: String?): String {
    val base = origin.trimEnd('/') + "/"
    return if (chat != null && CHAT_ID.matches(chat)) "$base?chat=$chat" else base
}

/**
 * Whether `url` is on `origin` (scheme, host and port). The shell only
 * navigates and downloads there; everything else goes to the browser.
 */
fun sameOrigin(origin: String, url: String): Boolean {
    val a = runCatching { URI(origin) }.getOrNull() ?: return false
    val b = runCatching { URI(url) }.getOrNull() ?: return false
    return a.scheme.equals(b.scheme, ignoreCase = true) &&
        a.host != null && a.host.equals(b.host, ignoreCase = true) &&
        port(a) == port(b)
}

private fun port(uri: URI): Int = when {
    uri.port != -1 -> uri.port
    uri.scheme.equals("http", ignoreCase = true) -> 80
    uri.scheme.equals("https", ignoreCase = true) -> 443
    else -> -1
}

/**
 * The UTF-8 name in `filename*=` (web/files.ts sends it next to an ASCII
 * `filename=` that turns CJK into underscores), made safe as one file name;
 * null when there is none.
 */
fun dispositionName(disposition: String?): String? {
    val encoded = disposition?.let { FILENAME_STAR.find(it) }?.groupValues?.get(1)
        ?: return null
    val name = runCatching { URLDecoder.decode(encoded, "UTF-8") }.getOrNull()
        ?: return null
    return name.replace(Regex("[/\\\\\\x00-\\x1f]"), "_")
        .trim().trimStart('.').ifEmpty { null }
}

private val FILENAME_STAR = Regex("filename\\*\\s*=\\s*UTF-8''([^;\\s]+)", RegexOption.IGNORE_CASE)
