package io.github.frankekn.enil

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinksTest {
    private val origin = "http://100.64.0.1:3440"

    @Test
    fun aChatIdBecomesTheQuery() {
        assertEquals("$origin/?chat=c0123_ab-C", chatUrl(origin, "c0123_ab-C"))
        assertEquals("$origin/?chat=u1", chatUrl("$origin/", "u1"))
        val longest = "u".repeat(128)
        assertEquals("$origin/?chat=$longest", chatUrl(origin, longest))
    }

    @Test
    fun anythingElseOpensThePlainPage() {
        for (bad in listOf(null, "", "a b", "x&key=1", "../u1", "u1\n", "u".repeat(129))) {
            assertEquals(bad.toString(), "$origin/", chatUrl(origin, bad))
        }
    }

    @Test
    fun onlyTheOriginItselfIsSameOrigin() {
        for (url in listOf("$origin/", "$origin/api/file?path=a", "HTTP://100.64.0.1:3440/x")) {
            assertTrue(url, sameOrigin(origin, url))
        }
        for (url in listOf(
            "http://100.64.0.1/", "https://100.64.0.1:3440/", "http://100.64.0.2:3440/",
            "http://100.64.0.1:3440.evil.example/", "https://line.me/R/x", "mailto:a@b",
            "intent://x#Intent;end", "not a url",
        )) {
            assertFalse(url, sameOrigin(origin, url))
        }
        assertTrue(sameOrigin("http://h", "http://h:80/"))
    }

    @Test
    fun theUtf8NameWinsAndStaysOneFile() {
        val sent = "attachment; filename=\"___.pdf\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20v2.pdf"
        assertEquals("報告 v2.pdf", dispositionName(sent))
        assertEquals("a+b.txt", dispositionName("attachment; filename*=utf-8''a%2Bb.txt"))
        assertEquals("_.._x", dispositionName("attachment; filename*=UTF-8''%2F..%2Fx"))
        assertEquals("env", dispositionName("attachment; filename*=UTF-8''..env"))
        for (none in listOf(null, "", "attachment", "attachment; filename=\"a.txt\"",
            "attachment; filename*=UTF-8''%E5%A", "attachment; filename*=UTF-8''..")) {
            assertNull(none.toString(), dispositionName(none))
        }
    }
}
