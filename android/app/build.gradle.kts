plugins {
    id("com.android.application")
}

// Signing values come from the environment (CI secrets or local shell).
// providers.environmentVariable().orNull returned null here and left the
// release bundle unsigned, which made signReleaseBundle fail with an NPE.
val keystorePath = System.getenv("TE_KEYSTORE_PATH")
val keystorePassword = System.getenv("TE_KEYSTORE_PASSWORD")
val teKeyAlias = System.getenv("TE_KEY_ALIAS") ?: "upload"
val teKeyPassword = System.getenv("TE_KEY_PASSWORD")

android {
    namespace = "com.orkeit.testerexchange"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.orkeit.testerexchange"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        create("release") {
            if (!keystorePath.isNullOrBlank()) {
                storeFile = file(keystorePath)
            }
            storePassword = keystorePassword
            keyAlias = teKeyAlias
            keyPassword = teKeyPassword
            storeType = "PKCS12"
            enableV1Signing = true
            enableV2Signing = true
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (!keystorePath.isNullOrBlank()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
