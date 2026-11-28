using MissionPlanner.Controls;
using Microsoft.Web.WebView2.WinForms;
using System;
using System.Windows.Forms;

namespace MissionPlanner.GCSViews.ConfigurationView
{
    public partial class ConfigAM32 : MyUserControl, IActivate
    {
        private WebView2 webView;
        private bool _hasNavigated = false;

        public ConfigAM32()
        {
            InitializeComponent();
        }

        private void InitializeComponent()
        {
            this.webView = new WebView2();
            this.SuspendLayout();
            //
            // webView
            //
            this.webView.Dock = DockStyle.Fill;
            this.webView.Location = new System.Drawing.Point(0, 0);
            this.webView.Name = "webView";
            this.webView.Size = new System.Drawing.Size(800, 600);
            this.webView.TabIndex = 0;
            //
            // ConfigAM32
            //
            this.Controls.Add(this.webView);
            this.Name = "ConfigAM32";
            this.Size = new System.Drawing.Size(800, 600);
            this.ResumeLayout(false);
        }

        private const string ConfiguratorUrl = "https://am32.ca/configurator";

        public async void Activate()
        {
#if LIB
            // No embedded browser here (WebView2 is Windows only): offer the
            // configurator in the system browser instead.
            if (!_hasNavigated)
            {
                _hasNavigated = true;
                webView.Visible = false;
                var open = new MyButton
                {
                    Text = "Open AM32 Configurator in browser",
                    AutoSize = true,
                    Location = new System.Drawing.Point(20, 20),
                };
                open.Click += (s, e) =>
                {
                    Common.MessageShowAgain("AM32 Configurator", "Make sure to disconnect from Mission Planner before using AM32 configurator.");
                    try
                    {
                        System.Diagnostics.Process.Start(ConfiguratorUrl);
                    }
                    catch (Exception ex)
                    {
                        CustomMessageBox.Show("Open " + ConfiguratorUrl + " in your browser.\n" + ex.Message);
                    }
                };
                Controls.Add(open);
            }
            return;
#endif
            if (!_hasNavigated)
            {
                _hasNavigated = true;

                Common.MessageShowAgain("AM32 Configurator", "Make sure to disconnect from Mission Planner before using AM32 configurator.");

                try
                {
                    await webView.EnsureCoreWebView2Async(null);
                    webView.CoreWebView2.Navigate(ConfiguratorUrl);
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine("WebView2 error: " + ex.Message);
                }
            }
        }
    }
}
