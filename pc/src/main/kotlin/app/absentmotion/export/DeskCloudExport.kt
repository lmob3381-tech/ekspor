package app.absentmotion.export

import android.content.Context
import android.net.Uri
import java.io.File

/**
 * Cloud export credentials and workflow dispatch are an Android-app feature. The Linux desktop
 * runner uses app.absentmotion.pc.runCloudJob directly and must not act as a cloud client.
 */
class CloudSaved(val uris: List<Uri>, val mime: String, val where: String)

object CloudExport {
    enum class Stage { Uploading, Waiting, Downloading, Saving }

    val available: Boolean get() = false
    fun available(context: Context): Boolean = false

    suspend fun run(
        context: Context,
        packageFile: File,
        kind: ExportKind,
        settings: ExportSettings,
        frame: Int,
        name: String,
        includeAddedEffects: Boolean,
        onProgress: (Float, Stage) -> Unit,
    ): CloudSaved = throw UnsupportedOperationException("Cloud export is available in the Android app")
}
