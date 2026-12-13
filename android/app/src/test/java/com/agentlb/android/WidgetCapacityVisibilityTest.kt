package com.agentlb.android

import com.agentlb.android.core.WidgetSnapshot
import com.agentlb.android.widget.AgentLbWidgetProvider
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetCapacityVisibilityTest {
    @Test
    fun namedProfileProdukcjaStaysVisible() {
        val snapshot = WidgetSnapshot(
            serverName = "Produkcja",
            remaining5hPct = 72,
            remaining24hPct = 61,
            enabledAccounts = 3,
        )
        assertTrue(AgentLbWidgetProvider.capacityLineVisible(snapshot))
    }

    @Test
    fun enabledAccountsZeroHides() {
        val snapshot = WidgetSnapshot(
            serverName = "Produkcja",
            remaining5hPct = 72,
            remaining24hPct = 61,
            enabledAccounts = 0,
        )
        assertFalse(AgentLbWidgetProvider.capacityLineVisible(snapshot))
    }

    @Test
    fun bothPercentsNullHides() {
        val snapshot = WidgetSnapshot(
            serverName = "Produkcja",
            remaining5hPct = null,
            remaining24hPct = null,
            enabledAccounts = 3,
        )
        assertFalse(AgentLbWidgetProvider.capacityLineVisible(snapshot))
    }

    @Test
    fun oneWindowStillShows() {
        val snapshot = WidgetSnapshot(
            serverName = "Produkcja",
            remaining5hPct = 72,
            remaining24hPct = null,
            enabledAccounts = 1,
        )
        assertTrue(AgentLbWidgetProvider.capacityLineVisible(snapshot))
    }
}
