plugins {
    id("com.android.application")
}

// Read signing values through Gradle providers so CI environment changes are
// never hidden by a reused daemon or configuration cache.
val keystorePath = providers.environmentVariable("TE_KEYSTORE_PATH").orNull
    ?: System.getenv("TE_KEYSTORE_PATH")
val keystorePassword = providers.environmentVariable("TE_KEYSTORE_PASSWORD").orNull
    ?: System.getenv("TE_KEYSTORE_PASSWORD")
val keyAlias = providers.environmentVariable("TE_KEY_ALIAS").orNull
    ?: System.getenv("TE_KEY_ALIAS")
    ?: "upload"
val keyPassword = providers.environmentVariable("TE_KEY_PASSWORD").orNull
    ?: System.getenv("TE_KEY_PASSWORD")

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
            this.keyAlias = keyAlias
            this.keyPassword = keyPassword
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
