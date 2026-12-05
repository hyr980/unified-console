using UnifiedConsole.Desktop.Models;

namespace UnifiedConsole.Desktop.Services;

public sealed class ConsoleConfigService
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    private readonly string _configFilePath;

    public ConsoleProfile Current { get; private set; }
    public string? LastLoadWarning { get; private set; }
    public string? LastSaveError { get; private set; }

    public event Action<ConsoleProfile>? ProfileChanged;

    public ConsoleConfigService()
        : this(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "UnifiedConsole",
            "desktop-config.json"))
    {
    }

    public ConsoleConfigService(string configFilePath)
    {
        _configFilePath = configFilePath;
        var dir = Path.GetDirectoryName(_configFilePath);
        if (!string.IsNullOrWhiteSpace(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var detectedRepo = DetectRepoRoot();
        Current = LoadOrCreate(detectedRepo);
    }

    public bool TryUpdateProfile(ConsoleProfile updated, out string? error)
    {
        var next = updated.Clone();
        if (string.IsNullOrWhiteSpace(next.RepoRoot))
        {
            next.RepoRoot = DetectRepoRoot();
        }

        var ok = Save(next, out error);
        LastSaveError = error;
        Current = next;
        ProfileChanged?.Invoke(Current);
        return ok;
    }

    public void UpdateProfile(ConsoleProfile updated)
    {
        TryUpdateProfile(updated, out _);
    }

    public bool ApplyPreset(EnvironmentPreset preset)
    {
        var repo = string.IsNullOrWhiteSpace(Current.RepoRoot) ? DetectRepoRoot() : Current.RepoRoot;
        var next = preset == EnvironmentPreset.Production
            ? ConsoleProfile.CreateProduction(repo)
            : ConsoleProfile.CreateDevelopment(repo);
        next.UseDarkTheme = Current.UseDarkTheme;
        next.UseMockFallbackWhenOffline = Current.UseMockFallbackWhenOffline;
        next.NodeExecutable = Current.NodeExecutable;
        next.OfficeUiToken = Current.OfficeUiToken;
        return TryUpdateProfile(next, out _);
    }

    private ConsoleProfile LoadOrCreate(string detectedRepo)
    {
        var hasExistingFile = File.Exists(_configFilePath);
        if (hasExistingFile)
        {
            try
            {
                var json = File.ReadAllText(_configFilePath);
                var loaded = JsonSerializer.Deserialize<ConsoleProfile>(json, JsonOpts);
                if (loaded is not null)
                {
                    if (string.IsNullOrWhiteSpace(loaded.RepoRoot))
                    {
                        loaded.RepoRoot = detectedRepo;
                    }
                    if (string.IsNullOrWhiteSpace(loaded.DataRoot))
                    {
                        loaded.DataRoot = Path.Combine(
                            loaded.RepoRoot,
                            loaded.Preset == EnvironmentPreset.Production ? "data" : Path.Combine(".dev", "data"));
                    }
                    if (loaded.BiliPort <= 0)
                    {
                        loaded.BiliPort = loaded.Preset == EnvironmentPreset.Production ? 19394 : 29394;
                    }
                    if (loaded.DouyinPort <= 0 || (loaded.Preset == EnvironmentPreset.Production && loaded.DouyinPort == 29396))
                    {
                        loaded.DouyinPort = loaded.Preset == EnvironmentPreset.Production ? 19396 : 29396;
                    }
                    return loaded;
                }

                BackupCorruptConfig("配置文件反序列化为空");
            }
            catch (Exception ex)
            {
                BackupCorruptConfig($"读取配置文件失败，已回退默认配置：{ex.Message}");
            }

            // 坏档已备份（或读取失败），仅在内存中回退默认配置，避免覆盖原文件。
            return ConsoleProfile.CreateDevelopment(detectedRepo);
        }

        var def = ConsoleProfile.CreateDevelopment(detectedRepo);
        Save(def, out var saveErr);
        LastSaveError = saveErr;
        return def;
    }

    private void BackupCorruptConfig(string reason)
    {
        LastLoadWarning = reason;
        try
        {
            var dir = Path.GetDirectoryName(_configFilePath) ?? ".";
            var name = Path.GetFileNameWithoutExtension(_configFilePath);
            var ext = Path.GetExtension(_configFilePath);
            var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
            var backupPath = Path.Combine(dir, $"{name}.corrupt-{stamp}{ext}");
            File.Copy(_configFilePath, backupPath, overwrite: true);
        }
        catch (Exception ex)
        {
            LastLoadWarning = $"{reason}（备份坏档失败：{ex.Message}）";
        }
    }

    private bool Save(ConsoleProfile profile, out string? error)
    {
        var dir = Path.GetDirectoryName(_configFilePath);
        string? tmpPath = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(dir))
            {
                Directory.CreateDirectory(dir);
            }
            tmpPath = $"{_configFilePath}.tmp.{Guid.NewGuid():N}";
            var payload = JsonSerializer.Serialize(profile, JsonOpts);
            File.WriteAllText(tmpPath, payload);
            File.Move(tmpPath, _configFilePath, overwrite: true);
            error = null;
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            if (tmpPath is not null)
            {
                try
                {
                    if (File.Exists(tmpPath)) File.Delete(tmpPath);
                }
                catch
                {
                    // 清理临时文件失败不影响错误上报
                }
            }
            return false;
        }
    }

    private static string DetectRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "supervisor", "index.mjs")) &&
                File.Exists(Path.Combine(dir.FullName, "shared", "env.mjs")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }

        var cwd = new DirectoryInfo(Directory.GetCurrentDirectory());
        while (cwd is not null)
        {
            if (File.Exists(Path.Combine(cwd.FullName, "supervisor", "index.mjs")))
            {
                return cwd.FullName;
            }
            cwd = cwd.Parent;
        }

        // 最后兜底：用当前工作目录（发行版不写死盘符）。
        // 真找不到仓库时，后面调用方会按"未就绪"处理并提示用户，不会静默指向别人的机器。
        return Directory.GetCurrentDirectory();
    }
}
