import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun readRootPackageVersion(): String {
    val pkgFile = rootProject.file("../package.json")
    if (!pkgFile.exists()) return "1.3.0"
    val match = Regex(""""version"\s*:\s*"([^"]+)"""").find(pkgFile.readText())
    return match?.groupValues?.get(1)?.trim() ?: "1.3.0"
}

/**
 * Deterministic monotonic Android versionCode from semver:
 *   major * 1_000_000 + minor * 10_000 + patch * 100 + prereleaseOrdinal
 * Examples:
 *   1.3.0-beta.1 -> 1030001
 *   1.3.0-beta.2 -> 1030002
 *   1.3.0-rc.1   -> 1030050
 *   1.3.0        -> 1030099
 */
fun computeVersionCode(versionName: String): Int {
    val match = Regex("""^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z]+)\.?(\d+)?)?""").find(versionName.trim())
        ?: return 1000000
    val major = match.groupValues[1].toInt()
    val minor = match.groupValues[2].toInt()
    val patch = match.groupValues[3].toInt()
    val preTag = match.groupValues[4].lowercase()
    val preNum = match.groupValues[5].toIntOrNull() ?: 0
    val ordinal = when (preTag) {
        "" -> 99
        "alpha" -> (preNum.coerceIn(1, 20))
        "beta" -> (preNum.coerceIn(1, 49))
        "rc" -> (49 + preNum.coerceIn(1, 49))
        else -> 1
    }
    return major * 1_000_000 + minor * 10_000 + patch * 100 + ordinal
}

val resolvedVersionName: String =
    (project.findProperty("appVersionName") as String?)?.takeIf { it.isNotBlank() }
        ?: System.getenv("ANDROID_VERSION_NAME")?.takeIf { it.isNotBlank() }
        ?: readRootPackageVersion()

val resolvedVersionCode: Int = computeVersionCode(resolvedVersionName)

val keystoreProps = Properties().apply {
    val propsFile = rootProject.file("keystore.properties")
    if (propsFile.exists()) {
        propsFile.inputStream().use { load(it) }
    }
}

fun signingValue(envKey: String, propKey: String): String? =
    System.getenv(envKey)?.takeIf { it.isNotBlank() }
        ?: keystoreProps.getProperty(propKey)?.takeIf { it.isNotBlank() }

val ksPath = signingValue("ANDROID_KEYSTORE_PATH", "storeFile")
val ksPassword = signingValue("ANDROID_KEYSTORE_PASSWORD", "storePassword")
val ksAlias = signingValue("ANDROID_KEY_ALIAS", "keyAlias")
val ksKeyPassword = signingValue("ANDROID_KEY_PASSWORD", "keyPassword") ?: ksPassword
val hasReleaseSigning = !ksPath.isNullOrBlank() &&
    file(ksPath).exists() &&
    !ksPassword.isNullOrBlank() &&
    !ksAlias.isNullOrBlank() &&
    !ksKeyPassword.isNullOrBlank()

val requireReleaseSigning =
    (project.findProperty("requireReleaseSigning") as String?)?.equals("true", ignoreCase = true) == true

android {
    namespace = "io.github.tuvalo.bluoscompanion"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.tuvalo.bluoscompanion"
        minSdk = 29
        targetSdk = 35
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(ksPath!!)
                storePassword = ksPassword
                keyAlias = ksAlias
                keyPassword = ksKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            } else if (requireReleaseSigning) {
                throw GradleException(
                    "Release signing credentials are missing. Provide ANDROID_KEYSTORE_PATH, " +
                        "ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD " +
                        "or create android/keystore.properties."
                )
            }
        }
        debug {
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.13.0")
}
