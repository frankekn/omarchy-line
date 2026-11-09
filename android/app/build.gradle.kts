plugins {
    alias(libs.plugins.android.application)
}

// The one daemon this build talks to, fixed at build time
// (docs/android-shell-plan.zh-TW.md §7.2): -Penil.origin=http://host:port
val origin = providers.gradleProperty("enil.origin")
    .getOrElse("http://100.113.231.96:3440")
// Scheme, host and port only: it goes into BuildConfig as a string, into
// chatUrl() as the base and into network_security_config as the one host.
require(Regex("^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$").matches(origin)) {
    "enil.origin must look like http://100.64.0.1:3440 (no path, no slash), got: $origin"
}

android {
    namespace = "io.github.frankekn.enil"
    // androidx.core 1.19 compiles against 37; targetSdk (runtime behaviour)
    // stays at 36.
    compileSdk = 37

    defaultConfig {
        applicationId = "io.github.frankekn.enil"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "ORIGIN", "\"$origin\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        warningsAsErrors = true
        checkDependencies = true
        // Version nags age with the calendar, not with the code; dependency
        // bumps are a deliberate change to libs.versions.toml.
        disable += setOf(
            "AndroidGradlePluginVersion",
            "GradleDependency",
            "NewerVersionAvailable",
            "OldTargetApi",
            // The page's icon has no one-colour glyph to theme yet.
            "MonochromeLauncherIcon",
        )
    }
}

dependencies {
    implementation(libs.androidx.core)
    implementation(libs.androidx.activity)
    testImplementation(libs.junit)
}
