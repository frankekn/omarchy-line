package io.github.frankekn.enil

import android.os.Bundle
import android.widget.TextView
import androidx.activity.ComponentActivity

/** Skeleton only; the WebView arrives in §7.6 step 2. */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(TextView(this).apply { text = BuildConfig.ORIGIN })
    }
}
