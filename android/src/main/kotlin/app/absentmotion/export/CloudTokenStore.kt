package app.absentmotion.export

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.InputType
import android.widget.EditText
import android.widget.Toast
import app.absentmotion.R
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores the user's GitHub token encrypted with a key held by Android Keystore.
 *
 * The ciphertext is in noBackupFilesDir: clearing app data removes it, and uninstalling the
 * app removes the app's private data and Keystore key. The token is never compiled into the APK.
 */
object CloudTokenStore {
    private const val Alias = "lelemotion.github-cloud-token.v1"
    private const val FileName = "github-cloud-token.enc"
    private const val IvSize = 12
    private val lock = Any()

    fun hasToken(context: Context): Boolean = load(context) != null

    fun load(context: Context): String? = synchronized(lock) {
        val file = File(context.noBackupFilesDir, FileName)
        if (!file.isFile) return@synchronized null
        try {
            val bytes = file.readBytes()
            if (bytes.size <= IvSize) throw IllegalStateException("Invalid encrypted token")
            val secret = key(create = false) ?: throw IllegalStateException("Encryption key is missing")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secret, GCMParameterSpec(128, bytes, 0, IvSize))
            String(cipher.doFinal(bytes, IvSize, bytes.size - IvSize), Charsets.UTF_8)
                .takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            file.delete()
            null
        }
    }

    fun save(context: Context, token: String) = synchronized(lock) {
        val clean = token.trim()
        require(clean.length >= 20) { "The GitHub token looks too short" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true) ?: error("Could not create encryption key"))
        val encrypted = cipher.iv + cipher.doFinal(clean.toByteArray(Charsets.UTF_8))
        val target = File(context.noBackupFilesDir, FileName)
        val temporary = File(context.noBackupFilesDir, "$FileName.tmp")
        try {
            FileOutputStream(temporary).use { output ->
                output.write(encrypted)
                output.fd.sync()
            }
            Files.move(
                temporary.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
        } finally {
            temporary.delete()
        }
    }

    fun clear(context: Context) = synchronized(lock) {
        File(context.noBackupFilesDir, FileName).delete()
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        store.deleteEntry(Alias)
    }

    private fun key(create: Boolean): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(Alias, null) as? SecretKey)?.let { return it }
        if (!create) return null
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(
                KeyGenParameterSpec.Builder(
                    Alias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build(),
            )
            generateKey()
        }
    }
}

/** Required first-run setup. The user may leave the app, but cloud exports need a saved token. */
object CloudTokenPrompt {
    fun show(activity: Activity) {
        if (activity.isFinishing || CloudTokenStore.hasToken(activity)) return
        val input = EditText(activity).apply {
            hint = activity.getString(R.string.cloud_pat_hint)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true)
            setSelectAllOnFocus(false)
        }
        val dialog = AlertDialog.Builder(activity)
            .setTitle(R.string.cloud_pat_title)
            .setMessage(R.string.cloud_pat_message)
            .setView(input)
            .setPositiveButton(R.string.cloud_pat_save, null)
            .setNegativeButton(R.string.cloud_pat_exit) { _, _ -> activity.finish() }
            .setCancelable(false)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val token = input.text?.toString().orEmpty().trim()
                if (token.length < 20) {
                    input.error = activity.getString(R.string.cloud_pat_invalid)
                } else {
                    try {
                        CloudTokenStore.save(activity, token)
                        dialog.dismiss()
                    } catch (_: Exception) {
                        input.error = activity.getString(R.string.cloud_pat_save_failed)
                        Toast.makeText(activity, R.string.cloud_pat_save_failed, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
        dialog.show()
    }
}
