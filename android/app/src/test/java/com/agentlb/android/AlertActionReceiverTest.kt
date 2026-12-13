package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.work.AlertActionReceiver
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetSocketAddress

class AlertActionReceiverTest {

    @Test
    fun poolTestThrowsWhenHttp200ReturnsOkFalse(): Unit = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/status") { exchange ->
            val body = """{"accounts":[{"id":"acc-1","name":"claude-1","provider":"anthropic"}]}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/api/test/chat") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val body = """{"ok":false,"status":503,"error":"upstream unavailable"}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val config = testConfig(server.address.port)
            try {
                AlertActionReceiver.performPool(AgentLbApiClient(), config, "test", "acc-1")
                fail("Expected AgentLbApiException when sendTestChat returns ok=false")
            } catch (e: AgentLbApiException) {
                assertEquals(503, e.httpStatus)
                assertEquals("upstream unavailable", e.message)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun poolTestDefaultsTo502WhenStatusAndErrorMissing(): Unit = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/status") { exchange ->
            val body = """{"accounts":[{"id":"acc-1","name":"claude-1","provider":"anthropic"}]}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/api/test/chat") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val body = """{"ok":false}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val config = testConfig(server.address.port)
            try {
                AlertActionReceiver.performPool(AgentLbApiClient(), config, "test", "acc-1")
                fail("Expected AgentLbApiException when sendTestChat returns ok=false")
            } catch (e: AgentLbApiException) {
                assertEquals(502, e.httpStatus)
                assertEquals("test failed", e.message)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun poolTestSucceedsWhenHttp200ReturnsOkTrue(): Unit = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/status") { exchange ->
            val body = """{"accounts":[{"id":"acc-1","name":"claude-1","provider":"anthropic"}]}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/api/test/chat") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val body = """{"ok":true,"status":200,"reply":"OK"}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val config = testConfig(server.address.port)
            AlertActionReceiver.performPool(AgentLbApiClient(), config, "test", "acc-1")
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun agyTestThrowsWhenHttp200ReturnsOkFalse(): Unit = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/agent-lb/api/agy/accounts/test") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val body = """{"ok":false,"error":"account restricted"}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val config = testConfig(server.address.port)
            try {
                AlertActionReceiver.performAgy(AgentLbApiClient(), config, "test", "agy-1")
                fail("Expected AgentLbApiException when agyTestAccount returns ok=false")
            } catch (e: AgentLbApiException) {
                assertEquals(502, e.httpStatus)
                assertEquals("account restricted", e.message)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun agyTestSucceedsWhenHttp200ReturnsOkTrue(): Unit = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/agent-lb/api/agy/accounts/test") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val body = """{"ok":true,"ms":120}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val config = testConfig(server.address.port)
            AlertActionReceiver.performAgy(AgentLbApiClient(), config, "test", "agy-1")
        } finally {
            server.stop(0)
        }
    }

    private fun testConfig(port: Int): ServerConfig {
        val profile = ServerProfile("test", "Test", "http://127.0.0.1:$port", "test-key")
        return ServerConfig(profiles = listOf(profile), activeProfileId = profile.id)
    }
}
