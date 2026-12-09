package app.absentmotion.pc

import android.content.Desk
import androidx.compose.ui.graphics.toArgb
import app.absentmotion.effects.AddedEffectPreview
import app.absentmotion.effects.AddedEffectStore
import app.absentmotion.effects.readBundledAddedEffect
import app.absentmotion.engine.EngineThread
import app.absentmotion.export.ExportKind
import app.absentmotion.export.ExportPrefs
import app.absentmotion.export.Exporter
import app.absentmotion.export.FolderExport
import app.absentmotion.export.settingsFromJson
import app.absentmotion.i18n.AppText
import app.absentmotion.library.ImportReport
import app.absentmotion.library.Importer
import app.absentmotion.library.ProjectStore
import app.absentmotion.ui.theme.Am
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import kotlin.system.exitProcess

fun runCloudJob(jobPath: String) {
    val workData = Files.createTempDirectory("lelemotion-cloud-data").toFile()
    System.setProperty("am.data", workData.path)
    val context = Desk.context
    AppText.install(context)

    val jobFile = File(jobPath)
    var outDir = File(jobFile.parentFile ?: File("."), "out")
    var engine: EngineThread? = null
    var ok = false
    try {
        val job = JSONObject(jobFile.readText())
        val packageFile = File(job.getString("package"))
        val kind = ExportKind.valueOf(job.getString("kind"))
        outDir = File(job.optString("out", outDir.path)).apply { deleteRecursively(); mkdirs() }
        val name = job.optString("name", "Cloud export")
        val frame = job.optInt("frame", 0)
        val includeEffects = job.optBoolean("effects", true)

        val store = ProjectStore(context)
        val imported = Importer.forApp(context, store).import { packageFile.inputStream() }
        val report = imported.firstOrNull() ?: throw IllegalStateException("The project package could not be imported")
        val scene = store.load(report.id) ?: throw IllegalStateException("The imported project could not be opened")
        val fallback = ExportPrefs(context).load(kind, scene)
        val settings = job.optJSONObject("settings")?.let { settingsFromJson(it, fallback) } ?: fallback

        installBundledEffects(context, report)
        val renderer = EngineThread(Am.PreviewBg.toArgb(), context)
        engine = renderer
        println("LMCloud: rendering ${kind.name} for $name from ${packageFile.name}")
        val exporter = Exporter(context, renderer, FolderExport(outDir))
        var lastPct = -1
        runBlocking {
            exporter.export(kind, scene, settings, frame, name, includeAddedEffects = includeEffects) { progress ->
                val pct = (progress.coerceIn(0f, 1f) * 100).toInt()
                if (pct / 5 != lastPct / 5) {
                    lastPct = pct
                    println("LMCloud: progress $pct%")
                }
            }
        }
        writeCloudManifest(outDir, null)
        println("LMCloud: render finished")
        ok = true
    } catch (t: Throwable) {
        System.err.println("LMCloud: render failed: ${t.message}")
        t.printStackTrace()
        runCatching { writeCloudManifest(outDir, t) }
    } finally {
        runCatching { engine?.close() }
        runCatching { workData.deleteRecursively() }
    }
    exitProcess(if (ok) 0 else 1)
}

private fun installBundledEffects(context: android.content.Context, report: ImportReport?) {
    val bundled = report?.bundledEffects.orEmpty()
    if (bundled.isEmpty()) return
    val effects = bundled.mapNotNull { (entry, bytes) ->
        readBundledAddedEffect(entry, bytes).second.getOrNull()
    }
    if (effects.isEmpty()) return
    AddedEffectStore(context)
        .putAll(effects.map { AddedEffectPreview(it, true, null) })
}

private fun writeCloudManifest(outDir: File, error: Throwable?) {
    outDir.mkdirs()
    val manifest = JSONObject()
    if (error == null) {
        val files = JSONArray()
        outDir.walkTopDown().filter { it.isFile && it.name != "cloud-result.json" }.sortedBy { it.path }.forEach { file ->
            files.put(
                JSONObject()
                    .put("path", file.relativeTo(outDir).invariantSeparatorsPath)
                    .put("name", file.name)
                    .put("size", file.length())
                    .put("mime", cloudMimeOf(file.name))
            )
        }
        manifest.put("ok", true).put("files", files)
    } else {
        manifest.put("ok", false).put("error", (error.message ?: error.toString()).take(1500))
    }
    File(outDir, "cloud-result.json").writeText(manifest.toString())
}

private fun cloudMimeOf(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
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
