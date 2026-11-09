package io.github.frankekn.enil

/** The same chat id shape the page accepts for `?chat=` (app.js). */
private val CHAT_ID = Regex("^[A-Za-z0-9_-]{1,128}$")

/** The page URL that opens `chat`, or the plain page when the id is not one. */
fun chatUrl(origin: String, chat: String?): String {
    val base = origin.trimEnd('/') + "/"
    return if (chat != null && CHAT_ID.matches(chat)) "$base?chat=$chat" else base
}
