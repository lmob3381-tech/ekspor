package app.absentmotion.export

import android.content.Context
import android.net.Uri
import android.util.Base64
import app.absentmotion.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.ZipInputStream
import kotlin.coroutines.coroutineContext

class CloudException(message: String, cause: Throwable? = null) : IOException(message, cause)

class CloudSaved(val uris: List<Uri>, val mime: String, val where: String)

/**
 * Runs an export on the public GitHub Actions runner: the project package is uploaded to a
 * release, a workflow renders it on an Android emulator, and the result is downloaded with
 * several range connections at once, then saved through MediaStore.
 */
object CloudExport {
    enum class Stage { Uploading, Waiting, Downloading, Saving }

    private const val Tag = "cloud-jobs"
    private const val Api = "https://api.github.com"
    private const val Uploads = "https://uploads.github.com"
    private const val Workers = 12
    private const val PollMs = 10_000L
    private const val WaitMinutes = 150L

    val available: Boolean get() = BuildConfig.CLOUD_TOKEN.isNotEmpty()

    suspend fun run(
        context: Context,
        packageFile: File,
        kind: ExportKind,
        settings: ExportSettings,
        frame: Int,
        name: String,
        includeAddedEffects: Boolean,
        onProgress: (Float, Stage) -> Unit,
    ): CloudSaved = withContext(Dispatchers.IO) {
        check(available) { "Cloud export is not configured in this build" }
        if (!packageFile.isFile || packageFile.length() == 0L) throw CloudException("The project package could not be built")
        val job = System.currentTimeMillis().toString(36) + "-" + java.util.UUID.randomUUID().toString().replace("-", "").take(8)
        val jobAsset = "job-$job.absproj"
        val resultAsset = "result-$job.zip"
        val token = token()
        val repo = BuildConfig.CLOUD_REPO
        val release = ensureRelease(token, repo)
        val releaseId = release.getLong("id")
        var uploadedId: Long? = null
        var downloadedId: Long? = null
        onProgress(0.05f, Stage.Uploading)
        try {
            uploadedId = uploadAsset(token, repo, releaseId, jobAsset, packageFile) { done ->
                onProgress(0.05f + done * 0.13f, Stage.Uploading)
            }
            val inputs = JSONObject()
                .put("job", job)
                .put("asset", jobAsset)
                .put("kind", kind.name)
                .put("name", name)
                .put("frame", frame.coerceAtLeast(0).toString())
                .put("effects", includeAddedEffects.toString())
                .put("settings", settingsToJson(settings).toString())
            dispatch(token, repo, inputs)
            onProgress(0.18f, Stage.Waiting)
            waitForRun(token, repo, job) { done -> onProgress(0.18f + done * 0.52f, Stage.Waiting) }
            val result = waitForAsset(token, repo, releaseId, resultAsset) { done -> onProgress(0.70f + done * 0.08f, Stage.Waiting) }
            downloadedId = result.getLong("id")
            val work = File(context.cacheDir, "cloud-download").apply { deleteRecursively(); mkdirs() }
            val zip = File(work, resultAsset)
            try {
                downloadAsset(token, repo, result.getLong("id"), zip) { done -> onProgress(0.78f + done * 0.15f, Stage.Downloading) }
                val dir = File(work, "out").apply { deleteRecursively(); mkdirs() }
                unzip(zip, dir)
                val saved = saveResults(context, dir) { done -> onProgress(0.93f + done * 0.07f, Stage.Saving) }
                onProgress(1f, Stage.Saving)
                saved
            } finally {
                work.deleteRecursively()
            }
        } finally {
            uploadedId?.let { runCatching { deleteAsset(token, repo, it) } }
            downloadedId?.let { runCatching { deleteAsset(token, repo, it) } }
        }
    }

    private fun token(): String {
        val text = BuildConfig.CLOUD_TOKEN
        if (text.isEmpty()) throw CloudException("Cloud export is not configured in this build")
        val bytes = Base64.decode(text, Base64.NO_WRAP)
        for (i in bytes.indices) bytes[i] = (bytes[i].toInt() xor (0x5A + i % 7)).toByte()
        return String(bytes, Charsets.UTF_8)
    }

    private fun ensureRelease(token: String, repo: String): JSONObject {
        val (code, text) = api(token, "GET", "/repos/$repo/releases/tags/$Tag")
        if (code == 200) return JSONObject(text)
        if (code != 404) throw CloudException("GitHub answered $code while looking for the job release: ${message(text)}")
        val body = JSONObject()
            .put("tag_name", Tag)
            .put("target_commitish", "main")
            .put("name", "Cloud export jobs")
            .put("body", "Temporary project packages and results of the in-app cloud export. Safe to delete.")
            .put("draft", false)
            .put("prerelease", true)
            .put("make_latest", "false")
        val (made, answer) = api(token, "POST", "/repos/$repo/releases", body.toString())
        if (made !in 200..299) throw CloudException("GitHub could not create the job release ($made): ${message(answer)}")
        return JSONObject(answer)
    }

    private fun uploadAsset(token: String, repo: String, releaseId: Long, name: String, file: File, progress: (Float) -> Unit): Long {
        val query = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        val connection = URL("$Uploads/repos/$repo/releases/$releaseId/assets?name=$query").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Accept", "application/vnd.github+json")
        connection.setRequestProperty("Content-Type", "application/octet-stream")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        connection.setFixedLengthStreamingMode(file.length())
        connection.connectTimeout = 30_000
        connection.readTimeout = 300_000
        try {
            val total = file.length().coerceAtLeast(1)
            file.inputStream().use { input ->
                connection.outputStream.use { output ->
                    val buffer = ByteArray(256 * 1024)
                    var sent = 0L
                    var last = -1
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        sent += read
                        val percent = (sent * 100 / total).toInt()
                        if (percent != last) { last = percent; progress(sent.toFloat() / total) }
                    }
                    output.flush()
                }
            }
            val code = connection.responseCode
            val text = read(if (code in 200..299) connection.inputStream else connection.errorStream)
            if (code !in 200..299) throw CloudException("GitHub could not store the project ($code): ${message(text)}")
            return JSONObject(text).getLong("id")
        } finally {
            connection.disconnect()
        }
    }

    private fun dispatch(token: String, repo: String, inputs: JSONObject) {
        val body = JSONObject().put("ref", "main").put("inputs", inputs)
        val (code, text) = api(token, "POST", "/repos/$repo/actions/workflows/${BuildConfig.CLOUD_WORKFLOW}/dispatches", body.toString())
        if (code !in 200..299) throw CloudException("GitHub could not start the cloud renderer ($code): ${message(text)}")
    }

    private suspend fun waitForRun(token: String, repo: String, job: String, progress: (Float) -> Unit) {
        val title = "cloud-export $job"
        val start = System.currentTimeMillis()
        var id: Long? = null
        while (id == null) {
            coroutineContext.ensureActive()
            if (System.currentTimeMillis() - start > 180_000) throw CloudException("The cloud workflow did not start in time")
            val runs = JSONObject(apiJson(token, "GET", "/repos/$repo/actions/runs?event=workflow_dispatch&per_page=50")).getJSONArray("workflow_runs")
            for (i in 0 until runs.length()) {
                val run = runs.optJSONObject(i) ?: continue
                if (run.optString("display_title") == title || run.optString("name") == title) { id = run.optLong("id"); break }
            }
            if (id == null) Thread.sleep(5_000)
        }
        val runId = id
        val deadline = start + TimeUnit.MINUTES.toMillis(WaitMinutes)
        while (true) {
            coroutineContext.ensureActive()
            if (System.currentTimeMillis() > deadline) throw CloudException("The cloud render took too long")
            val run = JSONObject(apiJson(token, "GET", "/repos/$repo/actions/runs/$runId"))
            val status = run.optString("status")
            val conclusion = run.optString("conclusion")
            var fraction = 0f
            var failure: String? = null
            val jobs = JSONObject(apiJson(token, "GET", "/repos/$repo/actions/runs/$runId/jobs")).getJSONArray("jobs")
            for (i in 0 until jobs.length()) {
                val one = jobs.optJSONObject(i) ?: continue
                val steps = one.optJSONArray("steps") ?: continue
                var done = 0
                for (s in 0 until steps.length()) {
                    val step = steps.optJSONObject(s) ?: continue
                    if (step.optString("status") == "completed") done++
                    if (step.optString("conclusion") == "failure") failure = step.optString("name")
                }
                if (steps.length() > 0) fraction = done.toFloat() / steps.length()
            }
            progress(fraction.coerceIn(0f, 1f))
            if (status == "completed") {
                if (conclusion != "success") throw CloudException("The cloud render failed" + failure?.let { " at: $it" }.orEmpty())
                return
            }
            Thread.sleep(PollMs)
        }
    }

    private suspend fun waitForAsset(token: String, repo: String, releaseId: Long, name: String, timeoutMs: Long = TimeUnit.MINUTES.toMillis(10), progress: (Float) -> Unit = {}): JSONObject {
        val start = System.currentTimeMillis()
        while (true) {
            coroutineContext.ensureActive()
            val assets = JSONArray(apiJson(token, "GET", "/repos/$repo/releases/$releaseId/assets?per_page=100"))
            for (i in 0 until assets.length()) {
                val asset = assets.optJSONObject(i) ?: continue
                if (asset.optString("name") == name) return asset
            }
            if (System.currentTimeMillis() - start > timeoutMs) throw CloudException("The cloud did not publish the export result")
            progress(((System.currentTimeMillis() - start).toFloat() / timeoutMs).coerceIn(0f, 1f))
            Thread.sleep(if (timeoutMs <= 1_000) 1_000 else PollMs)
        }
    }

    private fun downloadAsset(token: String, repo: String, assetId: Long, destination: File, progress: (Float) -> Unit) {
        val connection = URL("$Api/repos/$repo/releases/assets/$assetId").openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Accept", "application/octet-stream")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        val code = connection.responseCode
        val location = connection.getHeaderField("Location")
        connection.disconnect()
        val url = when {
            code in 300..399 && !location.isNullOrBlank() -> location
            code in 200..299 -> "$Api/repos/$repo/releases/assets/$assetId"
            else -> throw CloudException("GitHub could not offer the export result ($code)")
        }
        val ranged = if (url.startsWith(Api)) null else probe(url)
        if (ranged != null && ranged.second >= 1 shl 20) downloadRanges(url, ranged.second, destination, progress)
        else {
            val signed = if (url.startsWith(Api)) signedLocation(token, repo, assetId) else url
            downloadSingle(signed, if (signed.startsWith(Api)) token else null, destination, progress)
        }
    }

    private fun signedLocation(token: String, repo: String, assetId: Long): String {
        val connection = URL("$Api/repos/$repo/releases/assets/$assetId").openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Accept", "application/octet-stream")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        val code = connection.responseCode
        val location = connection.getHeaderField("Location")
        connection.disconnect()
        return if (code in 300..399 && !location.isNullOrBlank()) location else "$Api/repos/$repo/releases/assets/$assetId"
    }

    private fun probe(url: String): Pair<Boolean, Long>? = runCatching {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.setRequestProperty("Range", "bytes=0-0")
        connection.connectTimeout = 20_000
        connection.readTimeout = 20_000
        val code = connection.responseCode
        val range = connection.getHeaderField("Content-Range")
        connection.disconnect()
        if (code != 206 || range == null) return@runCatching null
        val total = range.substringAfterLast('/', "").toLongOrNull() ?: return@runCatching null
        true to total
    }.getOrNull()

    private fun downloadRanges(url: String, total: Long, destination: File, progress: (Float) -> Unit) {
        destination.parentFile?.mkdirs()
        RandomAccessFile(destination, "rw").use { it.setLength(total) }
        val chunk = (total + Workers - 1) / Workers
        val sent = AtomicLong(0)
        val failed = AtomicBoolean(false)
        val last = AtomicLong(-1)
        val pool = Executors.newFixedThreadPool(Workers)
        val latch = CountDownLatch(Workers)
        try {
            for (worker in 0 until Workers) {
                val from = worker * chunk
                val to = minOf(total - 1, from + chunk - 1)
                if (from > to) { latch.countDown(); continue }
                pool.execute {
                    try {
                        var attempt = 0
                        while (true) {
                            try {
                                val connection = URL(url).openConnection() as HttpURLConnection
                                connection.setRequestProperty("Range", "bytes=$from-$to")
                                connection.connectTimeout = 30_000
                                connection.readTimeout = 120_000
                                val code = connection.responseCode
                                if (code != 206) throw IOException("range answer $code")
                                RandomAccessFile(destination, "rw").use { file ->
                                    file.seek(from)
                                    connection.inputStream.use { input ->
                                        val buffer = ByteArray(256 * 1024)
                                        while (true) {
                                            if (failed.get()) throw IOException("another connection failed")
                                            val read = input.read(buffer)
                                            if (read < 0) break
                                            file.write(buffer, 0, read)
                                            val done = sent.addAndGet(read.toLong())
                                            val percent = (done * 100 / total).toInt()
                                            if (last.getAndSet(percent.toLong()) != percent.toLong()) progress(done.toFloat() / total)
                                        }
                                    }
                                }
                                break
                            } catch (e: Exception) {
                                if (++attempt >= 4) throw e
                                Thread.sleep(1_000L * attempt)
                            }
                        }
                    } catch (e: Throwable) {
                        failed.set(true)
                    } finally {
                        latch.countDown()
                    }
                }
            }
            latch.await()
        } finally {
            pool.shutdownNow()
        }
        if (failed.get() || destination.length() != total) throw CloudException("The result download was interrupted")
        progress(1f)
    }

    private fun downloadSingle(url: String, token: String?, destination: File, progress: (Float) -> Unit) {
        destination.parentFile?.mkdirs()
        val connection = URL(url).openConnection() as HttpURLConnection
        token?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
        connection.connectTimeout = 30_000
        connection.readTimeout = 120_000
        val total = connection.contentLengthLong.takeIf { it > 0 } ?: 0L
        connection.inputStream.use { input ->
            destination.outputStream().use { output ->
                val buffer = ByteArray(256 * 1024)
                var sent = 0L
                var last = -1
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    output.write(buffer, 0, read)
                    sent += read
                    if (total > 0) {
                        val percent = (sent * 100 / total).toInt()
                        if (percent != last) { last = percent; progress(sent.toFloat() / total) }
                    }
                }
            }
        }
        progress(1f)
    }

    private fun unzip(zip: File, dir: File) {
        val root = dir.canonicalFile
        ZipInputStream(zip.inputStream().buffered()).use { input ->
            while (true) {
                val entry = input.nextEntry ?: break
                if (entry.isDirectory) continue
                val target = File(root, entry.name).canonicalFile
                if (target != root && !target.path.startsWith(root.path + File.separator)) throw CloudException("The result archive is not safe")
                target.parentFile?.mkdirs()
                target.outputStream().use { output -> input.copyTo(output, 256 * 1024) }
                input.closeEntry()
            }
        }
    }

    private fun saveResults(context: Context, dir: File, progress: (Float) -> Unit): CloudSaved {
        val manifest = File(dir, "cloud-result.json")
        if (!manifest.isFile) throw CloudException("The cloud render produced no result")
        val json = runCatching { JSONObject(manifest.readText()) }.getOrElse { throw CloudException("The cloud result is damaged", it) }
        if (!json.optBoolean("ok")) throw CloudException(json.optString("error").ifBlank { "The cloud render failed" })
        val files = json.optJSONArray("files") ?: JSONArray()
        if (files.length() == 0) throw CloudException("The cloud render produced no files")
        val store = MediaStoreExport(context)
        val uris = ArrayList<Uri>()
        var firstMime = ""
        var where = ""
        for (i in 0 until files.length()) {
            val file = files.optJSONObject(i) ?: continue
            val path = file.optString("path")
            val name = file.optString("name").ifBlank { File(path).name }
            val mime = file.optString("mime").ifBlank { mimeOf(name) }
            val source = File(dir, path).canonicalFile
            if (source != dir.canonicalFile && !source.path.startsWith(dir.canonicalPath + File.separator)) continue
            if (!source.isFile) continue
            val uri = store.save(null, name, mime) { output -> source.inputStream().use { it.copyTo(output) } }
            uris += uri
            if (firstMime.isEmpty()) firstMime = mime
            if (where.isEmpty()) where = location(mime)
            progress((i + 1f) / files.length())
        }
        if (uris.isEmpty()) throw CloudException("None of the exported files could be saved")
        return CloudSaved(uris, firstMime, where)
    }

    private fun location(mime: String) = when {
        mime.startsWith("video/") -> "Movies/$AppFolder"
        mime.startsWith("image/") -> "Pictures/$AppFolder"
        mime.startsWith("audio/") -> "Music/$AppFolder"
        else -> "Documents/$AppFolder"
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

    private fun deleteAsset(token: String, repo: String, assetId: Long) {
        val connection = URL("$Api/repos/$repo/releases/assets/$assetId").openConnection() as HttpURLConnection
        connection.requestMethod = "DELETE"
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        connection.connectTimeout = 20_000
        connection.readTimeout = 30_000
        runCatching { connection.responseCode; connection.inputStream?.close() }
        connection.disconnect()
    }

    private fun apiJson(token: String, method: String, path: String, body: String? = null): String {
        val (code, text) = api(token, method, path, body)
        if (code !in 200..299) throw CloudException("GitHub answered $code: ${message(text)}")
        return text
    }

    private fun api(token: String, method: String, path: String, body: String? = null): Pair<Int, String> {
        val connection = URL("$Api$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Accept", "application/vnd.github+json")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        connection.setRequestProperty("User-Agent", "AbsentMotion-cloud-export")
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        if (body != null) {
            val bytes = body.toByteArray(Charsets.UTF_8)
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
        }
        val code = connection.responseCode
        val text = read(if (code in 200..299) connection.inputStream else connection.errorStream)
        connection.disconnect()
        return code to text
    }

    private fun read(stream: InputStream?): String = stream?.use { input ->
        val out = ByteArrayOutputStream()
        input.copyTo(out, 16 * 1024)
        out.toString(Charsets.UTF_8.name())
    }.orEmpty()

    private fun message(text: String): String =
        runCatching { JSONObject(text).optString("message") }.getOrNull()?.takeIf { it.isNotBlank() } ?: text.take(300)
}
