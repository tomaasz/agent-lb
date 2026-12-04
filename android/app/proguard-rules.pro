# Keep Kotlin/Java metadata required by kotlinx.serialization, Reflection, ViewModel, and WorkManager under R8 full mode
-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod, RuntimeVisibleAnnotations

# Keep all Agent LB app classes, ViewModels, Workers, Widgets, and @Serializable DTOs/Companions/Serializers
-keep class com.agentlb.android.** { *; }
-keepclassmembers class com.agentlb.android.** { *; }

# Official kotlinx.serialization rules (R8 full mode safe)
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class **$$serializer { *; }
-keepclassmembers class * {
    @kotlinx.serialization.Serializable <fields>;
    @kotlinx.serialization.SerialName <fields>;
}
-keepclasseswithmembers class * {
    public static ** Companion;
}
-keepclassmembers class *$Companion {
    kotlinx.serialization.KSerializer serializer(...);
}

# Lifecycle ViewModel & AndroidViewModel constructors (invoked via reflection)
-keep public class * extends androidx.lifecycle.ViewModel {
    public <init>(...);
}
-keep public class * extends androidx.lifecycle.AndroidViewModel {
    public <init>(android.app.Application);
}

# WorkManager workers (invoked via reflection)
-keep public class * extends androidx.work.ListenableWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}

# OkHttp / Okio optional platform classes
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
