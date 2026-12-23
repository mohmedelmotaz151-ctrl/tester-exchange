plugins {
    id("com.android.application")
}

val keystorePath = System.getenv("TE_KEYSTORE_PATH")
val keystorePassword = System.getenv("TE_KEYSTORE_PASSWORD")
val keyAlias = System.getenv("TE_KEY_ALIAS") ?: "upload"
val keyPassword = System.getenv("TE_KEY_PASSWORD")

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
        if (!keystorePath.isNullOrBlank()) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = keystorePassword
                this.keyAlias = keyAlias
                this.keyPassword = keyPassword
            }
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
