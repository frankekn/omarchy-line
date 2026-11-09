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
val originHost = origin.substringAfter("://").substringBefore(":")

// Signed with the one key every install must share (§7.1) when
// tools/android/build.sh finds it; CI has none and builds unsigned.
val keystore = providers.gradleProperty("enil.keystore").orNull

/**
 * res/xml/network_security_config.xml: cleartext to the origin's host and
 * nowhere else. Tailscale's WireGuard is what encrypts the link.
 */
abstract class NetworkSecurityConfig : DefaultTask() {
    @get:Input
    abstract val host: Property<String>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun write() {
        val xml = outputDir.get().dir("xml").asFile
        xml.mkdirs()
        xml.resolve("network_security_config.xml").writeText(
            """
            <?xml version="1.0" encoding="utf-8"?>
            <network-security-config>
                <domain-config cleartextTrafficPermitted="true">
                    <domain includeSubdomains="false">${host.get()}</domain>
                </domain-config>
            </network-security-config>
            """.trimIndent() + "\n",
        )
    }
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

    signingConfigs {
        if (keystore != null) {
            create("enil") {
                storeFile = file(keystore)
                storePassword = file("$keystore.pass").readText().trim()
                keyAlias = "enil"
                keyPassword = storePassword
            }
        }
    }

    buildTypes {
        release {
            if (keystore != null) signingConfig = signingConfigs.getByName("enil")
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

androidComponents {
    onVariants { variant ->
        val task = tasks.register<NetworkSecurityConfig>("${variant.name}NetworkSecurityConfig") {
            host.set(originHost)
        }
        variant.sources.res?.addGeneratedSourceDirectory(task, NetworkSecurityConfig::outputDir)
    }
}

dependencies {
    implementation(libs.androidx.core)
    implementation(libs.androidx.activity)
    testImplementation(libs.junit)
}
