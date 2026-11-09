package io.github.frankekn.enil

import org.junit.Assert.assertEquals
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
}
