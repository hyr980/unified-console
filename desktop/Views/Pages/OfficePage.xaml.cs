using System.Windows.Input;
using System.Windows.Threading;
using UnifiedConsole.Desktop.Helpers;
using UnifiedConsole.Desktop.Services;
using UnifiedConsole.Desktop.ViewModels.Pages;
using Wpf.Ui.Abstractions.Controls;

namespace UnifiedConsole.Desktop.Views.Pages;

public partial class OfficePage : INavigableView<OfficeViewModel>
{
    private readonly DispatcherTimer _timer;
    private readonly ConsoleConfigService _config;

    public OfficeViewModel ViewModel { get; }

    public OfficePage(OfficeViewModel viewModel, ConsoleConfigService config)
    {
        ViewModel = viewModel;
        _config = config;
        DataContext = this;
        InitializeComponent();

        ViewModel.ThreadMarkdownChanged += md => ThreadReader.SetMarkdown(md, _config.Current.UseDarkTheme);
        ViewModel.FilePreviewMarkdownChanged += md => FileInboxReader.SetMarkdown(md, _config.Current.UseDarkTheme);
        ViewModel.FocusComposerRequested += () => Dispatcher.BeginInvoke(() => ComposerInput.Focus());
        ViewModel.ScrollChatToEndRequested += () => Dispatcher.BeginInvoke(() => ChatScrollViewer.ScrollToEnd(), DispatcherPriority.Background);

        _timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
        _timer.Tick += async (_, _) => await ViewModel.RefreshAllAsync();

        Loaded += async (_, _) =>
        {
            await ViewModel.RefreshAllAsync();
            _timer.Start();
        };
        Unloaded += (_, _) => _timer.Stop();
    }

    private async void ComposerInput_OnKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter && !Keyboard.Modifiers.HasFlag(ModifierKeys.Shift))
        {
            e.Handled = true;
            await ViewModel.SendMessageAsync();
        }
    }
}
