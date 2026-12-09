package app.absentmotion

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import androidx.compose.ui.graphics.toArgb
import app.absentmotion.audio.OfflineMix
import app.absentmotion.audio.Resampler
import app.absentmotion.engine.EngineThread
import app.absentmotion.export.ExportAudio
import app.absentmotion.export.ExportDebug
import app.absentmotion.export.ThermalLevel
import app.absentmotion.export.ThermalMonitor
import app.absentmotion.export.ExportKind
import app.absentmotion.export.ExportPrefs
import app.absentmotion.export.ExportRun
import app.absentmotion.export.Exporter
import app.absentmotion.export.FolderExport
import app.absentmotion.export.settingsFromJson
import app.absentmotion.i18n.AppText
import app.absentmotion.i18n.keepLegacyLanguage
import app.absentmotion.library.Importer
import app.absentmotion.library.ProjectStore
import app.absentmotion.media.MediaBackend
import app.absentmotion.ui.theme.Am
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Headless renderer used by the GitHub Actions emulator. It is only part of debug builds: the
 * workflow installs the x86_64 debug APK, pushes a project package and a job description into
 * the app's external files, starts this activity with `am start`, and pulls the output folder.
 */
class CloudRunnerActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var engine: EngineThread? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        AppText.install(this)
        keepLegacyLanguage(this)
        MediaBackend.ffampReaders = app.absentmotion.ffamp.FfampMedia
        val path = intent.getStringExtra("job") ?: File(filesDir, "cloud/job.json").path
        scope.launch { runJob(File(path)) }
    }

    override fun onDestroy() {
        scope.cancel()
        engine?.close()
        super.onDestroy()
    }

    private suspend fun runJob(jobFile: File) {
        var outDir = File(filesDir, "cloud/out")
        try {
            val job = withContext(Dispatchers.IO) { JSONObject(jobFile.readText()) }
            val packageFile = File(job.getString("package"))
            val kind = ExportKind.valueOf(job.getString("kind"))
            outDir = File(job.optString("out", outDir.path)).apply { deleteRecursively(); mkdirs() }
            val name = job.optString("name", "Cloud export")
            val frame = job.optInt("frame", 0)
            val includeEffects = job.optBoolean("effects", true)
            val store = ProjectStore(this)
            val imported = withContext(Dispatchers.IO) {
                Importer.forApp(this@CloudRunnerActivity, store).import { packageFile.inputStream() }
            }
            val report = imported.firstOrNull() ?: throw IllegalStateException("The project package could not be imported")
            val scene = withContext(Dispatchers.IO) { store.load(report.id) } ?: throw IllegalStateException("The imported project could not be opened")
            val fallback = ExportPrefs(this).load(kind, scene)
            val settings = job.optJSONObject("settings")?.let { settingsFromJson(it, fallback) } ?: fallback
            ThermalMonitor.of(applicationContext).forced = ThermalLevel.Normal
            ExportDebug.cloudMode = true
            ExportAudio.mixFor = { document, rate -> OfflineMix.of(this, document, Resampler.HIGH, rate) }
            installBundledEffects(report)
            val renderer = EngineThread(Am.PreviewBg.toArgb(), applicationContext) { true }
            engine = renderer
            ExportRun.visible = false
            ExportRun.begin(this, R.string.export_running_cloud) { scope.cancel() }
            ExportRun.progress = 0.01f
            Log.i("AMCloud", "rendering ${kind.name} for $name from ${packageFile.name}")
            val exporter = Exporter(applicationContext, renderer, FolderExport(outDir))
            exporter.export(kind, scene, settings, frame, name, includeAddedEffects = includeEffects) { progress ->
                ExportRun.progress = progress.coerceIn(0f, 1f)
            }
            writeManifest(outDir, null)
            ExportRun.progress = 1f
            ExportRun.end(true)
            Log.i("AMCloud", "render finished")
        } catch (t: Throwable) {
            Log.e("AMCloud", "render failed", t)
            runCatching { writeManifest(outDir, t) }
            ExportRun.end(false)
        } finally {
            engine?.close()
            engine = null
            ExportDebug.cloudMode = false
            ThermalMonitor.of(applicationContext).forced = null
            ExportAudio.mixFor = null
            withContext(Dispatchers.Main) { finishAndRemoveTask() }
        }
    }

    private fun installBundledEffects(report: app.absentmotion.library.ImportReport?) {
        val bundled = report?.bundledEffects.orEmpty()
        if (bundled.isEmpty()) return
        val effects = bundled.mapNotNull { (entry, bytes) ->
            app.absentmotion.effects.readBundledAddedEffect(entry, bytes).second.getOrNull()
        }
        if (effects.isEmpty()) return
        app.absentmotion.effects.AddedEffectStore(applicationContext)
            .putAll(effects.map { app.absentmotion.effects.AddedEffectPreview(it, true, null) })
    }

    private fun writeManifest(outDir: File, error: Throwable?) {
        outDir.mkdirs()
        val manifest = JSONObject()
        if (error == null) {
            val files = JSONArray()
            outDir.walkTopDown().filter { it.isFile && it.name != "cloud-result.json" }.sortedBy { it.path }.forEach { file ->
                files.put(JSONObject()
                    .put("path", file.relativeTo(outDir).invariantSeparatorsPath)
                    .put("name", file.name)
                    .put("size", file.length())
                    .put("mime", mimeOf(file.name)))
            }
            manifest.put("ok", true).put("files", files)
        } else {
            manifest.put("ok", false).put("error", (error.message ?: error.toString()).take(1500))
        }
        File(outDir, "cloud-result.json").writeText(manifest.toString())
    }

    private fun mimeOf(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "mp4", "m4v" -> "video/mp4"
        "mov" -> "video/quicktime"
        "webm" -> "video/webm"
        "mkv" -> "video/x-matroska"
        "gif" -> "image/gif"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "bmp" -> "image/bmp"
        "wav" -> "audio/x-wav"
        "flac" -> "audio/flac"
        "m4a" -> "audio/mp4"
        "ogg" -> "audio/ogg"
        "mp3" -> "audio/mpeg"
        "xml" -> "text/xml"
        else -> "application/octet-stream"
    }
}
