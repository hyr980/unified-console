using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using UnifiedConsole.Desktop.Models;

namespace UnifiedConsole.Desktop.Services;

public sealed class ApiCallResult<T>
{
    public bool Ok { get; init; }
    public int StatusCode { get; init; }
    public T? Data { get; init; }
    public string? Error { get; init; }
    public BindingMutationResponse? ConflictBody { get; init; }
}

public sealed class ControlApiClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true
    };

    private readonly ConsoleConfigService _config;
    private HttpClient _http;

    public ControlApiClient(ConsoleConfigService config)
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
        BaseAddress = new Uri(profile.ControlBaseUrl),
        Timeout = TimeSpan.FromSeconds(12)
    };

    public async Task<ControlHealthResponse?> ProbeHealthAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await _http.GetAsync("/health", ct);
            if (!resp.IsSuccessStatusCode) return null;
            var body = await resp.Content.ReadFromJsonAsync<ControlHealthResponse>(JsonOpts, ct);
            return body?.Service == "console-supervisor" ? body : null;
        }
        catch
        {
            return null;
        }
    }

    public async Task<ApiCallResult<SupervisorStatus>> GetStatusAsync(CancellationToken ct = default)
        => await GetAsync<SupervisorStatus>("/status", ct);

    public async Task<ApiCallResult<SupervisorStatus>> EnsureAsync(CancellationToken ct = default)
    {
        var alive = await ProbeHealthAsync(ct);
        if (alive is null)
        {
            var launched = await LaunchSupervisorDetachedAsync(ct);
            if (!launched.Ok)
            {
                return new ApiCallResult<SupervisorStatus> { Ok = false, Error = launched.Error };
            }
        }

        using var longCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        longCts.CancelAfter(TimeSpan.FromSeconds(45));
        return await PostAsync<SupervisorStatus>("/ensure", new { }, longCts.Token);
    }

    public async Task<ApiCallResult<SupervisorStatus>> StopAllAsync(CancellationToken ct = default)
        => await PostAsync<SupervisorStatus>("/stop", new { }, ct);

    public async Task<ApiCallResult<SupervisorStatus>> RetryServiceAsync(string service, CancellationToken ct = default)
        => await PostAsync<SupervisorStatus>("/retry", new { service }, ct);

    public async Task<ApiCallResult<AgentsResponse>> GetAgentsAsync(CancellationToken ct = default)
        => await GetAsync<AgentsResponse>("/agents", ct);

    public async Task<ApiCallResult<JsonElement>> UpsertAgentNickAsync(string agentId, string nick, CancellationToken ct = default)
        => await PostAsync<JsonElement>("/agents", new { id = agentId, nick }, ct);

    public async Task<ApiCallResult<SessionsResponse>> GetSessionsAsync(string agentId, CancellationToken ct = default)
        => await GetAsync<SessionsResponse>($"/sessions?agentId={Uri.EscapeDataString(agentId)}", ct);

    public async Task<ApiCallResult<BindingsResponse>> GetBindingsAsync(CancellationToken ct = default)
        => await GetAsync<BindingsResponse>("/bindings", ct);

    public async Task<ApiCallResult<BindingMutationResponse>> BindSessionAsync(
        string agentId,
        string purpose,
        string sessionId,
        string? workspace,
        string? host,
        int? expectedVersion,
        CancellationToken ct = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["agentId"] = agentId,
            ["purpose"] = purpose,
            ["sessionId"] = sessionId,
            ["workspace"] = workspace ?? string.Empty,
            ["host"] = host ?? string.Empty
        };
        if (expectedVersion.HasValue)
        {
            payload["expectedVersion"] = expectedVersion.Value;
        }

        return await SendMutationAsync(HttpMethod.Post, "/bindings", payload, ct);
    }

    public async Task<ApiCallResult<BindingMutationResponse>> UnbindSessionAsync(
        string agentId,
        string purpose,
        int? expectedVersion,
        CancellationToken ct = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["agentId"] = agentId,
            ["purpose"] = purpose
        };
        if (expectedVersion.HasValue)
        {
            payload["expectedVersion"] = expectedVersion.Value;
        }

        return await SendMutationAsync(HttpMethod.Delete, "/bindings", payload, ct);
    }

    public async Task<ApiCallResult<LogsResponse>> GetLogsAsync(
        long sinceSeq,
        string? service = null,
        string? level = null,
        int limit = 300,
        CancellationToken ct = default)
    {
        var qs = new List<string>
        {
            $"sinceSeq={sinceSeq}",
            $"limit={limit}"
        };
        if (!string.IsNullOrWhiteSpace(service) && service != "all")
        {
            qs.Add($"service={Uri.EscapeDataString(service)}");
        }
        if (!string.IsNullOrWhiteSpace(level) && level != "all")
        {
            qs.Add($"level={Uri.EscapeDataString(level)}");
        }

        return await GetAsync<LogsResponse>($"/logs?{string.Join("&", qs)}", ct);
    }

    private async Task<(bool Ok, string? Error)> LaunchSupervisorDetachedAsync(CancellationToken ct)
    {
        var profile = _config.Current;
        var supervisorEntry = Path.Combine(profile.RepoRoot, "supervisor", "index.mjs");
        if (!File.Exists(supervisorEntry))
        {
            return (false, $"找不到托管入口文件：{supervisorEntry}");
        }

        var dataRoot = profile.EffectiveDataRoot;
        var logDir = Path.Combine(dataRoot, "control", "logs");
        Directory.CreateDirectory(logDir);
        var logFile = Path.Combine(logDir, "supervisor.log");

        // Mirror shared/ensure.mjs: detached process with stdout/stderr redirected to file, never piped to the UI.
        var nodeExe = string.IsNullOrWhiteSpace(profile.NodeExecutable) ? "node" : profile.NodeExecutable;
        var quotedCmd = $"\"{nodeExe}\" \"{supervisorEntry}\" >> \"{logFile}\" 2>&1";

        var psi = new ProcessStartInfo
        {
            FileName = "cmd.exe",
            Arguments = $"/c {quotedCmd}",
            WorkingDirectory = profile.RepoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = false,
            RedirectStandardOutput = false,
            RedirectStandardError = false
        };

        psi.Environment["CONSOLE_DATA_ROOT"] = dataRoot;
        psi.Environment["CONSOLE_PORT"] = profile.ControlPort.ToString();
        psi.Environment["OFFICE_PORT"] = profile.OfficePort.ToString();
        psi.Environment["MEM3_PORT"] = profile.MemoryPort.ToString();
        // ⚠️ 2026-12-05 补（修复方案第 2 块「备用启动完整传递全部服务端口」）：
        //    这条是 EnsureAsync → LaunchSupervisorDetachedAsync 那条备用启动路径，
        //    原来只传了三个端口，漏掉 BILI_PORT / DOUYIN_PORT，而另一条启动路径
        //    BackendProcessHost.cs 是传全的。两条路不一致 ⇒ 走备用启动拉起的实例，
        //    B 站/抖音会 fallback 到 shared/env.mjs 的默认 19394/19396，
        //    开发 profile 本该是 29394/29396，结果去抢生产端口。
        psi.Environment["BILI_PORT"] = profile.BiliPort.ToString();
        psi.Environment["DOUYIN_PORT"] = profile.DouyinPort.ToString();
        if (!string.IsNullOrWhiteSpace(profile.OfficeUiToken))
        {
            psi.Environment["OFFICE_UI_TOKEN"] = profile.OfficeUiToken;
        }

        try
        {
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            return (false, $"拉起托管进程失败：{ex.Message}");
        }

        var deadline = DateTime.UtcNow.AddSeconds(35);
        while (DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            await Task.Delay(400, ct);
            var health = await ProbeHealthAsync(ct);
            if (health is not null)
            {
                return (true, null);
            }
        }

        return (false, $"托管进程在 35 秒内未应答 /health（请检查 {logFile} 或端口 {profile.ControlPort} 是否被占用）");
    }

    private async Task<ApiCallResult<T>> GetAsync<T>(string path, CancellationToken ct)
    {
        try
        {
            using var resp = await _http.GetAsync(path, ct);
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

    private async Task<ApiCallResult<T>> PostAsync<T>(string path, object body, CancellationToken ct)
    {
        try
        {
            using var content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync(path, content, ct);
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

    private async Task<ApiCallResult<BindingMutationResponse>> SendMutationAsync(
        HttpMethod method,
        string path,
        object body,
        CancellationToken ct)
    {
        try
        {
            using var req = new HttpRequestMessage(method, path)
            {
                Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json")
            };
            using var resp = await _http.SendAsync(req, ct);
            var raw = await resp.Content.ReadAsStringAsync(ct);
            var parsed = string.IsNullOrWhiteSpace(raw)
                ? null
                : JsonSerializer.Deserialize<BindingMutationResponse>(raw, JsonOpts);

            if (resp.StatusCode == HttpStatusCode.Conflict)
            {
                return new ApiCallResult<BindingMutationResponse>
                {
                    Ok = false,
                    StatusCode = 409,
                    Error = parsed?.Error ?? "绑定版本冲突（409），后端记录已被更新",
                    ConflictBody = parsed
                };
            }

            if (!resp.IsSuccessStatusCode || parsed?.Ok == false)
            {
                return new ApiCallResult<BindingMutationResponse>
                {
                    Ok = false,
                    StatusCode = (int)resp.StatusCode,
                    Error = parsed?.Error ?? ExtractError(raw, resp.ReasonPhrase),
                    ConflictBody = parsed
                };
            }

            return new ApiCallResult<BindingMutationResponse>
            {
                Ok = true,
                StatusCode = (int)resp.StatusCode,
                Data = parsed
            };
        }
        catch (Exception ex)
        {
            return new ApiCallResult<BindingMutationResponse> { Ok = false, Error = ex.Message };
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
                // Ignore JSON parse error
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
