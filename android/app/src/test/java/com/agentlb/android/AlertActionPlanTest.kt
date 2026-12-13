package com.agentlb.android

import com.agentlb.android.core.AlertActionKind
import com.agentlb.android.core.AlertActionTarget
import com.agentlb.android.core.agyPinBody
import com.agentlb.android.core.alertActionExtras
import com.agentlb.android.core.alertActionRequestCode
import com.agentlb.android.core.disableBody
import com.agentlb.android.core.planAlertActions
import com.agentlb.android.core.poolPinBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertActionPlanTest {
    @Test
    fun oneAccountAlertForAdminOrOperatorPlansThreeActions() {
        val expected = listOf(AlertActionKind.DISABLE, AlertActionKind.PIN, AlertActionKind.TEST)
        assertEquals(expected, planAlertActions(1, "pool:acc-1:dead_refresh", "admin").map { it.kind })
        assertEquals(expected, planAlertActions(1, "agy:agy-9:quota", "operator").map { it.kind })
        assertEquals(AlertActionTarget.POOL, planAlertActions(1, "pool:acc-1:dead_refresh", "admin").first().target)
        assertEquals("acc-1", planAlertActions(1, "pool:acc-1:dead_refresh", "admin").first().accountId)
        assertEquals("agy-9", planAlertActions(1, "agy:agy-9:quota", "operator").first().accountId)
    }

    @Test
    fun viewerSummaryServerAndMissingRolePlanNothing() {
        assertTrue(planAlertActions(1, "pool:acc-1:dead_refresh", "viewer").isEmpty())
        assertTrue(planAlertActions(1, "pool:acc-1:dead_refresh", null).isEmpty())
        assertTrue(planAlertActions(1, "pool:acc-1:dead_refresh", "401").isEmpty())
        assertTrue(planAlertActions(2, "pool:acc-1:dead_refresh", "admin").isEmpty())
        assertTrue(planAlertActions(1, "server:quota-low", "admin").isEmpty())
    }

    @Test
    fun requestCodesDifferAndExtrasOmitSecrets() {
        val disable = alertActionRequestCode("pool:acc-1:dead_refresh", AlertActionKind.DISABLE)
        val pin = alertActionRequestCode("pool:acc-1:dead_refresh", AlertActionKind.PIN)
        val test = alertActionRequestCode("pool:acc-1:dead_refresh", AlertActionKind.TEST)
        val other = alertActionRequestCode("pool:acc-2:quota", AlertActionKind.DISABLE)
        assertTrue(setOf(disable, pin, test, other).size == 4)

        val extras = alertActionExtras("pool:acc-1:dead_refresh", AlertActionKind.DISABLE)
        assertEquals("disable", extras["action"])
        assertEquals("pool", extras["kind"])
        assertEquals("acc-1", extras["accountId"])
        assertFalse(extras.keys.any { it.equals("apiKey", ignoreCase = true) || it.equals("email", ignoreCase = true) || it.equals("cookie", ignoreCase = true) })
    }

    @Test
    fun disableIsForceOffAndPinUsesPriorityZeroOrFreshPinnedBit() {
        assertEquals(true, disableBody(AlertActionTarget.POOL)["disabled"])
        assertEquals(false, disableBody(AlertActionTarget.AGY)["enabled"])
        assertEquals(0, poolPinBody()["priority"])
        assertNull(agyPinBody(accountId = "agy-9", alreadyPinned = true))
        assertEquals("agy-9", agyPinBody(accountId = "agy-9", alreadyPinned = false))
    }
}
