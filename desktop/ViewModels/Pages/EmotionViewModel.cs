using UnifiedConsole.Desktop.Models;
using UnifiedConsole.Desktop.Services;

namespace UnifiedConsole.Desktop.ViewModels.Pages;

public partial class EmotionViewModel : ObservableObject
{
    private readonly ControlApiClient _control;
    private readonly MockDataService _mock;
    private readonly NavigationContextService _nav;

    [ObservableProperty]
    private ObservableCollection<string> _agentOptions = ["fish", "codex", "antigravity", "new-agent"];

    [ObservableProperty]
    private string _selectedAgentId = "fish";

    [ObservableProperty]
    private EmotionSnapshot? _currentSnapshot;

    [ObservableProperty]
    private bool _isEmptyState;

    [ObservableProperty]
    private bool _enableInjection = true;

    [ObservableProperty]
    private double _sensitivity = 0.6;

    [ObservableProperty]
    private string _saveMessage = string.Empty;

    public EmotionViewModel(ControlApiClient control, MockDataService mock, NavigationContextService nav)
    {
        _control = control;
        _mock = mock;
        _nav = nav;
        _nav.AgentSelectionChanged += OnAgentSelected;
        LoadEmotion();
    }

    private void OnAgentSelected(string agentId)
    {
        if (!AgentOptions.Contains(agentId))
        {
            AgentOptions.Add(agentId);
        }
        SelectedAgentId = agentId;
    }

    partial void OnSelectedAgentIdChanged(string value) => LoadEmotion();

    [RelayCommand]
    public async Task InitializeAsync()
    {
        if (!string.IsNullOrWhiteSpace(_nav.SelectedAgentId))
        {
            OnAgentSelected(_nav.SelectedAgentId);
        }

        var res = await _control.GetAgentsAsync();
        if (res.Ok && res.Data is not null)
        {
            var opts = res.Data.Agents.Select(a => a.Id).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            if (!opts.Contains("new-agent")) opts.Add("new-agent");
            if (opts.Count > 0)
            {
                var prev = SelectedAgentId;
                AgentOptions = new ObservableCollection<string>(opts);
                SelectedAgentId = opts.Contains(prev) ? prev : opts[0];
            }
        }
        LoadEmotion();
    }

    private void LoadEmotion()
    {
        SaveMessage = string.Empty;
        var snap = _mock.GetEmotion(SelectedAgentId);
        CurrentSnapshot = snap;
        if (snap is null)
        {
            IsEmptyState = true;
            EnableInjection = true;
            Sensitivity = 0.5;
        }
        else
        {
            IsEmptyState = false;
            EnableInjection = snap.EnableInjection;
            Sensitivity = snap.Sensitivity;
        }
    }

    [RelayCommand]
    public void SaveSettings()
    {
        if (CurrentSnapshot is not null)
        {
            CurrentSnapshot.EnableInjection = EnableInjection;
            CurrentSnapshot.Sensitivity = Sensitivity;
        }
        SaveMessage = $"已保存「{SelectedAgentId}」的情绪注入设置（Mock 演示，待 Batch 2 后端接口接入）。";
    }
}
