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

    public event Action<ConsoleProfile>? ProfileChanged;

    public ConsoleConfigService()
    {
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var dir = Path.Combine(appData, "UnifiedConsole");
        Directory.CreateDirectory(dir);
        _configFilePath = Path.Combine(dir, "desktop-config.json");

        var detectedRepo = DetectRepoRoot();
        Current = LoadOrCreate(detectedRepo);
    }

    public void UpdateProfile(ConsoleProfile updated)
    {
        Current = updated.Clone();
        if (string.IsNullOrWhiteSpace(Current.RepoRoot))
        {
            Current.RepoRoot = DetectRepoRoot();
        }
        Save(Current);
        ProfileChanged?.Invoke(Current);
    }

    public void ApplyPreset(EnvironmentPreset preset)
    {
        var repo = string.IsNullOrWhiteSpace(Current.RepoRoot) ? DetectRepoRoot() : Current.RepoRoot;
        var next = preset == EnvironmentPreset.Production
            ? ConsoleProfile.CreateProduction(repo)
            : ConsoleProfile.CreateDevelopment(repo);
        next.UseDarkTheme = Current.UseDarkTheme;
        next.UseMockFallbackWhenOffline = Current.UseMockFallbackWhenOffline;
        next.NodeExecutable = Current.NodeExecutable;
        next.OfficeUiToken = Current.OfficeUiToken;
        UpdateProfile(next);
    }

    private ConsoleProfile LoadOrCreate(string detectedRepo)
    {
        try
        {
            if (File.Exists(_configFilePath))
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
                    return loaded;
                }
            }
        }
        catch
        {
            // Fall back to default development profile if config file is corrupted.
        }

        var def = ConsoleProfile.CreateDevelopment(detectedRepo);
        Save(def);
        return def;
    }

    private void Save(ConsoleProfile profile)
    {
        try
        {
            File.WriteAllText(_configFilePath, JsonSerializer.Serialize(profile, JsonOpts));
        }
        catch
        {
            // Ignore disk write failure on non-critical preference save.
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
