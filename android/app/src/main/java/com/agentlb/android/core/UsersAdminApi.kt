package com.agentlb.android.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.io.IOException

private const val USERS_PATH = "/agent-lb/api/users"

@Serializable
internal enum class UserRole(val wireName: String) {
    @SerialName("viewer")
    VIEWER("viewer"),
    @SerialName("operator")
    OPERATOR("operator"),
    @SerialName("admin")
    ADMIN("admin"),
}

@Serializable
internal data class ManagedUser(
    val username: String,
    val role: UserRole = UserRole.VIEWER,
    val clientName: String? = null,
    val disabled: Boolean = false,
    val lastLoginAt: Long? = null,
    val loginCount: Long = 0,
    val tokenUsage: UserTokenUsage? = null,
)

@Serializable
internal data class UserTokenUsage(
    val totalTokens: Long = 0,
    val requests: Long = 0,
    val totalCostUsd: Double = 0.0,
    val last7dTokens: Long = 0,
    val last7dRequests: Long = 0,
    val daily7d: List<UserDailyUsage> = emptyList(),
)

@Serializable
internal data class UserDailyUsage(
    val date: String,
    val tokens: Long = 0,
    val requests: Long = 0,
)

@Serializable
internal data class UserAuditEvent(
    val timestamp: Long,
    val actor: String,
    val action: String,
    val target: String,
    val details: String? = null,
)

@Serializable
private data class UsersResponse(val ok: Boolean, val users: List<ManagedUser>)

@Serializable
private data class UserAuditResponse(val ok: Boolean, val auditLog: List<UserAuditEvent>)

@Serializable
private data class StationKeyList(val keys: List<StationKey>)

@Serializable
private data class StationKey(val name: String)

internal suspend fun AgentLbApiClient.fetchStationNames(config: ServerConfig): List<String> {
    val result = json.decodeFromString<StationKeyList>(executeAdminRequest(config, "/agent-lb/api/keys"))
    return result.keys.map { it.name }.filter { it.isNotBlank() }.distinct()
}

internal suspend fun AgentLbApiClient.fetchUsers(config: ServerConfig): List<ManagedUser> {
    val result = json.decodeFromString<UsersResponse>(executeAdminRequest(config, USERS_PATH))
    if (!result.ok) throw IOException("Nie udało się pobrać użytkowników.")
    return result.users
}

internal suspend fun AgentLbApiClient.fetchUserAudit(config: ServerConfig): List<UserAuditEvent> {
    val result = json.decodeFromString<UserAuditResponse>(executeAdminRequest(config, "$USERS_PATH/audit"))
    if (!result.ok) throw IOException("Nie udało się pobrać historii użytkowników.")
    return result.auditLog
}

internal suspend fun AgentLbApiClient.createUser(
    config: ServerConfig,
    username: String,
    password: String,
    role: UserRole,
    clientName: String?,
) = postUserChange(config, USERS_PATH, buildJsonObject {
    put("username", JsonPrimitive(username))
    put("password", JsonPrimitive(password))
    put("role", JsonPrimitive(role.wireName))
    put("clientName", clientName?.let(::JsonPrimitive) ?: JsonNull)
})

/** A null clientName leaves the assignment alone. An empty name removes it. */
internal suspend fun AgentLbApiClient.updateUser(
    config: ServerConfig,
    username: String,
    role: UserRole? = null,
    clientName: String? = null,
    disabled: Boolean? = null,
) = postUserChange(config, "$USERS_PATH/update", buildJsonObject {
    put("username", JsonPrimitive(username))
    if (role != null) put("role", JsonPrimitive(role.wireName))
    if (clientName != null) put("clientName", clientName.takeIf { it.isNotEmpty() }?.let(::JsonPrimitive) ?: JsonNull)
    if (disabled != null) put("disabled", JsonPrimitive(disabled))
})

internal suspend fun AgentLbApiClient.resetUserPassword(
    config: ServerConfig,
    username: String,
    password: String,
) = postUserChange(config, "$USERS_PATH/update", buildJsonObject {
    put("username", JsonPrimitive(username))
    put("password", JsonPrimitive(password))
})

internal suspend fun AgentLbApiClient.revokeUserSessions(config: ServerConfig, username: String) =
    postUserChange(config, "$USERS_PATH/revoke", buildJsonObject {
        put("username", JsonPrimitive(username))
    })

internal suspend fun AgentLbApiClient.deleteUser(config: ServerConfig, username: String) =
    postUserChange(config, "$USERS_PATH/delete", buildJsonObject {
        put("username", JsonPrimitive(username))
    })

private suspend fun AgentLbApiClient.postUserChange(config: ServerConfig, path: String, payload: JsonObject) {
    val result = json.decodeFromString<BasicActionResponse>(executeAdminRequest(config, path, payload))
    if (!result.ok) throw IOException("Serwer nie potwierdził zmiany użytkownika.")
}
