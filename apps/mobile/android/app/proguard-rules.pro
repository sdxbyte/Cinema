-keep class com.sdxbyte.cinema.** { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod public void *(com.getcapacitor.PluginCall);
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
