package com.agentlb.android.work

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.agentlb.android.MainActivity
import com.agentlb.android.R
import com.agentlb.android.core.AlertSeverity
import com.agentlb.android.core.FleetAlert

object AlertNotifier {
    const val CHANNEL_ALERTS = "agentlb_fleet_alerts"

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ALERTS,
            "Alerty floty Agent LB",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Powiadomienia o błędach kont, wygasających tokenach i wyczerpanych limitach"
        }
        manager.createNotificationChannel(channel)
    }

    fun notifyNewAlerts(context: Context, alerts: List<FleetAlert>) {
        if (alerts.isEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }
        ensureChannel(context)

        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val nm = NotificationManagerCompat.from(context)
        if (alerts.size == 1) {
            val alert = alerts.first()
            val notif = NotificationCompat.Builder(context, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_agentlb)
                .setContentTitle(alert.title)
                .setContentText(alert.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(alert.body))
                .setPriority(
                    if (alert.severity == AlertSeverity.CRITICAL) {
                        NotificationCompat.PRIORITY_HIGH
                    } else {
                        NotificationCompat.PRIORITY_DEFAULT
                    },
                )
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .build()
            nm.notify(alert.key.hashCode(), notif)
        } else {
            val criticalCount = alerts.count { it.severity == AlertSeverity.CRITICAL }
            val title = "Agent LB: ${alerts.size} nowych alertów" +
                if (criticalCount > 0) " ($criticalCount krytycznych)" else ""
            val inbox = NotificationCompat.InboxStyle().setBigContentTitle(title)
            alerts.take(5).forEach { inbox.addLine(it.title) }
            if (alerts.size > 5) inbox.setSummaryText("+${alerts.size - 5} więcej")

            val notif = NotificationCompat.Builder(context, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_agentlb)
                .setContentTitle(title)
                .setContentText(alerts.first().title)
                .setStyle(inbox)
                .setPriority(
                    if (criticalCount > 0) {
                        NotificationCompat.PRIORITY_HIGH
                    } else {
                        NotificationCompat.PRIORITY_DEFAULT
                    },
                )
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .build()
            nm.notify(SUMMARY_NOTIFICATION_ID, notif)
        }
    }

    private const val SUMMARY_NOTIFICATION_ID = 4401
}
