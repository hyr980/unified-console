using System.Text;
using UnifiedConsole.Desktop.Models;

namespace UnifiedConsole.Desktop.Services;

public sealed class MemoryApiClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true
    };

    private readonly ConsoleConfigService _config;
    private HttpClient _http;

    public MemoryApiClient(ConsoleConfigService config)
    {
        _config = config;
        _http = BuildClient(config.Current);
        _config.ProfileChanged += OnProfileChanged;
    }

    private void OnProfileChanged(ConsoleProfile profile)
    {
        var old = Interlocked.Exchange(ref _http, BuildClient(profile));
        old.Dispose();
    }

    private static HttpClient BuildClient(ConsoleProfile profile) => new(new HttpClientHandler { UseProxy = false })
    {
        BaseAddress = new Uri(profile.MemoryBaseUrl),
        Timeout = TimeSpan.FromSeconds(15)
    };

    public async Task<bool> CheckHealthAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await _http.GetAsync("/health", ct);
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    public Task<ApiCallResult<MemoryRecallResponse>> RecallAsync(
        string query,
        int topK = 12,
        string domain = "memory",
        CancellationToken ct = default)
    {
        var path = $"/recall?q={Uri.EscapeDataString(query)}&topK={topK}&domain={Uri.EscapeDataString(domain)}";
        return GetAsync<MemoryRecallResponse>(path, ct);
    }

    public Task<ApiCallResult<MemoryDetail>> GetDetailAsync(long id, CancellationToken ct = default)
        => GetAsync<MemoryDetail>($"/get?id={id}", ct);

    public Task<ApiCallResult<MaintenanceTasksResponse>> ListMaintenanceTasksAsync(CancellationToken ct = default)
        => GetAsync<MaintenanceTasksResponse>("/tasks?limit=100", ct);

    public Task<ApiCallResult<MemoryCategoriesResponse>> ListCategoriesAsync(
        string domain = "memory",
        CancellationToken ct = default)
        => GetAsync<MemoryCategoriesResponse>($"/list?categories=1&domain={Uri.EscapeDataString(domain)}", ct);

    public Task<ApiCallResult<MemoryCategoryItemsResponse>> ListCategoryItemsAsync(
        string category,
        int limit = 50,
        string domain = "memory",
        CancellationToken ct = default)
    {
        var path = $"/list?category={Uri.EscapeDataString(category)}&limit={limit}&domain={Uri.EscapeDataString(domain)}";
        return GetAsync<MemoryCategoryItemsResponse>(path, ct);
    }

    public Task<ApiCallResult<MemoryCatalogResponse>> PreviewCatalogAsync(bool full = true, CancellationToken ct = default)
    {
        var path = full ? "/catalog?full=1" : "/catalog";
        return PostAsync<MemoryCatalogResponse>(path, new { write = false }, null, ct);
    }

    public Task<ApiCallResult<AgentBucketListResponse>> GetAgentBucketListAsync(string agentId, CancellationToken ct = default)
        => GetAsync<AgentBucketListResponse>("/bucket/agent/list", new Dictionary<string, string> { ["x-mem3-agent"] = agentId }, ct);

    public Task<ApiCallResult<AgentBucketStatsResponse>> GetAgentBucketStatsAsync(string agentId, CancellationToken ct = default)
        => GetAsync<AgentBucketStatsResponse>("/bucket/agent/stats", new Dictionary<string, string> { ["x-mem3-agent"] = agentId }, ct);

    public Task<ApiCallResult<AgentBucketInjectResponse>> GetAgentBucketInjectAsync(string agentId, CancellationToken ct = default)
        => GetAsync<AgentBucketInjectResponse>("/bucket/agent/inject", new Dictionary<string, string> { ["x-mem3-agent"] = agentId }, ct);

    public Task<ApiCallResult<AgentBucketVersionsResponse>> GetAgentBucketVersionsAsync(string agentId, long id)
        => GetAsync<AgentBucketVersionsResponse>(
            $"/bucket/agent/versions?id={id}", new Dictionary<string, string> { ["x-mem3-agent"] = agentId }, default);

    public async Task<ApiCallResult<JsonElement>> RestoreAgentBucketVersionAsync(string agentId, long id, int version, string dataRoot)
    {
        string token;
        try
        {
            token = (await File.ReadAllTextAsync(Path.Combine(dataRoot, "control", "internal.token"))).Trim();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new ApiCallResult<JsonElement> { Ok = false, Error = "无法读取控制台管理凭条。" };
        }
        if (token.Length == 0)
            return new ApiCallResult<JsonElement> { Ok = false, Error = "控制台管理凭条为空。" };

        return await PostAsync<JsonElement>(
            $"/bucket/agent/restore?agentId={Uri.EscapeDataString(agentId)}", new { id, version },
            new Dictionary<string, string> { ["x-console-internal"] = token }, default);
    }

    public async Task<ApiCallResult<JsonElement>> OpenAccountPermanentLayerAsync(
        string agentId,
        string dataRoot,
        CancellationToken ct = default)
    {
        var tokenFile = Path.Combine(dataRoot, "control", "internal.token");
        if (!File.Exists(tokenFile))
        {
            return new ApiCallResult<JsonElement>
            {
                Ok = false,
                Error = $"找不到内部凭条：{tokenFile}"
            };
        }

        var token = (await File.ReadAllTextAsync(tokenFile, ct)).Trim();
        var headers = new Dictionary<string, string> { ["x-console-internal"] = token };
        return await PostAsync<JsonElement>($"/account/open?agent={Uri.EscapeDataString(agentId)}", new { }, headers, ct);
    }

    private Task<ApiCallResult<T>> GetAsync<T>(string path, CancellationToken ct)
        => GetAsync<T>(path, null, ct);

    private async Task<ApiCallResult<T>> GetAsync<T>(string path, Dictionary<string, string>? headers, CancellationToken ct)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, path);
            if (headers is not null)
            {
                foreach (var kv in headers)
                {
                    req.Headers.TryAddWithoutValidation(kv.Key, kv.Value);
                }
            }
            using var resp = await _http.SendAsync(req, ct);
            var raw = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                return new ApiCallResult<T>
                {
                    Ok = false,
                    StatusCode = (int)resp.StatusCode,
                    Error = ExtractError(raw, resp.ReasonPhrase)
                };
            }

            var data = JsonSerializer.Deserialize<T>(raw, JsonOpts);
            return new ApiCallResult<T> { Ok = true, StatusCode = (int)resp.StatusCode, Data = data };
        }
        catch (Exception ex)
        {
            return new ApiCallResult<T> { Ok = false, Error = ex.Message };
        }
    }

    private async Task<ApiCallResult<T>> PostAsync<T>(
        string path,
        object body,
        Dictionary<string, string>? headers,
        CancellationToken ct)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json")
            };
            if (headers is not null)
            {
                foreach (var kv in headers)
                {
                    req.Headers.TryAddWithoutValidation(kv.Key, kv.Value);
                }
            }

            using var resp = await _http.SendAsync(req, ct);
            var raw = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                return new ApiCallResult<T>
                {
                    Ok = false,
                    StatusCode = (int)resp.StatusCode,
                    Error = ExtractError(raw, resp.ReasonPhrase)
                };
            }

            var data = JsonSerializer.Deserialize<T>(raw, JsonOpts);
            return new ApiCallResult<T> { Ok = true, StatusCode = (int)resp.StatusCode, Data = data };
        }
        catch (Exception ex)
        {
            return new ApiCallResult<T> { Ok = false, Error = ex.Message };
        }
    }

    private static string ExtractError(string raw, string? fallback)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            try
            {
                using var doc = JsonDocument.Parse(raw);
                if (doc.RootElement.TryGetProperty("error", out var errProp) && errProp.ValueKind == JsonValueKind.String)
                {
                    return errProp.GetString() ?? raw;
                }
            }
            catch
            {
                // Ignore
            }
            return raw;
        }
        return fallback ?? "请求失败";
    }

    public void Dispose()
    {
        _config.ProfileChanged -= OnProfileChanged;
        _http.Dispose();
    }
}
