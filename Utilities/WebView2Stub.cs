#if LIB
// MissionPlannerLib (the macOS, iOS and Android builds) cannot use WebView2,
// which is Windows only. This stand-in has the members the pages use and never
// creates a browser: CoreWebView2 stays null, so callers that check it simply
// skip the web content.
using System;
using System.ComponentModel;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Microsoft.Web.WebView2.Core
{
    public class CoreWebView2
    {
        public void Navigate(string uri)
        {
        }

        public void NavigateToString(string html)
        {
        }
    }
}

namespace Microsoft.Web.WebView2.WinForms
{
    public class WebView2 : Control, ISupportInitialize
    {
        public static bool IsAvailable => false;

        public Core.CoreWebView2 CoreWebView2 => null;

        public bool AllowExternalDrop { get; set; }

        public object CreationProperties { get; set; }

        public Color DefaultBackgroundColor { get; set; } = Color.White;

        public double ZoomFactor { get; set; } = 1;

        public Task EnsureCoreWebView2Async(object environment = null)
        {
            return Task.FromResult(0);
        }

        public void BeginInit()
        {
        }

        public void EndInit()
        {
        }
    }
}
#endif
