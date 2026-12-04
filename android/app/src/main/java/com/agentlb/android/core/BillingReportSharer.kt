package com.agentlb.android.core

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

object BillingReportSharer {
    fun exportsDir(context: Context): File = File(context.cacheDir, "exports")

    suspend fun saveAndShareReport(
        context: Context,
        format: String,
        window: String,
        content: String,
    ): Boolean {
        val cleanFormat = if (format.equals("json", ignoreCase = true)) "json" else "csv"
        val cleanWindow = if (window == "7d") "7d" else "24h"
        val mimeType = if (cleanFormat == "json") "application/json" else "text/csv"

        val outFile = withContext(Dispatchers.IO) {
            val dir = exportsDir(context)
            if (!dir.exists() && !dir.mkdirs()) return@withContext null
            dir.listFiles()?.forEach { file ->
                if (file.isFile && (file.name.endsWith(".csv") || file.name.endsWith(".json"))) {
                    runCatching { file.delete() }
                }
            }
            val target = File(dir, "agent-lb-usage-$cleanWindow.$cleanFormat")
            target.writeText(content, Charsets.UTF_8)
            target
        } ?: return false

        return withContext(Dispatchers.Main) {
            runCatching {
                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    outFile,
                )
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = mimeType
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, "Agent LB — raport użycia ($cleanWindow, ${cleanFormat.uppercase()})")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(sendIntent, "Udostępnij raport użycia").apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(chooser)
                true
            }.getOrDefault(false)
        }
    }
}
