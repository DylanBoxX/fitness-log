pluginManagement {
    repositories {
        System.getenv("TRAINING_MAVEN")?.let { maven(it) }
        google(); mavenCentral(); gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        System.getenv("TRAINING_MAVEN")?.let { maven(it) }
        google(); mavenCentral()
    }
}
rootProject.name = "TrainingLog"
include(":app")
