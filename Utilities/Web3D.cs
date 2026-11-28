using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using log4net;
using Newtonsoft.Json;

namespace MissionPlanner.Utilities
{
    /// <summary>
    /// The browser 3D view: httpserver serves its page (web3d/, at /3d/) and streams the scene to
    /// it over a websocket (/websocket/3d): every vehicle with a position, the selected vehicle's
    /// mission and home, and ADS-B traffic. The page draws them with three.js on satellite terrain,
    /// so it works where the OpenGL 3D map does not (the macOS app) and in any browser.
    /// </summary>
    public static class Web3D
    {
        private static readonly ILog log = LogManager.GetLogger(typeof(Web3D));

        public const string PagePrefix = "/3d/";
        public const int Port = 56781;
        public static string Url => "http://127.0.0.1:" + Port + PagePrefix;

        private const int IntervalMs = 100;

        private static readonly JsonSerializerSettings json = new JsonSerializerSettings
        {
            // NaN and Infinity are not JSON
            FloatFormatHandling = FloatFormatHandling.DefaultValue,
            ReferenceLoopHandling = ReferenceLoopHandling.Ignore,
        };

        private static readonly Dictionary<string, string> types =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                {".html", "text/html; charset=utf-8"},
                {".js", "text/javascript; charset=utf-8"},
                {".mjs", "text/javascript; charset=utf-8"},
                {".css", "text/css; charset=utf-8"},
                {".json", "application/json"},
                {".png", "image/png"},
                {".jpg", "image/jpeg"},
                {".svg", "image/svg+xml"},
                {".txt", "text/plain; charset=utf-8"},
            };

        /// <summary>
        /// The web3d folder: next to the program, or in the macOS app bundle's Contents/Resources
        /// (one folder up from the assemblies' Contents/MonoBundle).
        /// </summary>
        public static string Root
        {
            get
            {
                var running = Settings.GetRunningDirectory();
                var beside = Path.Combine(running, "web3d");
                if (Directory.Exists(beside))
                    return Path.GetFullPath(beside);
                var resources = Path.GetFullPath(Path.Combine(running, "..", "Resources", "web3d"));
                return Directory.Exists(resources) ? resources : Path.GetFullPath(beside);
            }
        }

        public static bool IsPageRequest(string requestLine)
        {
            return requestLine.Contains(" " + PagePrefix) || requestLine.Contains(" /3d ");
        }

        public static bool IsStreamRequest(string requestLine)
        {
            return requestLine.Contains(" /websocket/3d");
        }

        /// <summary>Answers "GET /3d/... HTTP/1.1" with a file from Root, or 404.</summary>
        public static void ServeFile(Stream stream, string requestLine)
        {
            var match = Regex.Match(requestLine, @"^\S+\s+(\S+)\s+HTTP/", RegexOptions.IgnoreCase);
            var path = match.Success ? match.Groups[1].Value : PagePrefix;
            var query = path.IndexOf('?');
            if (query >= 0)
                path = path.Substring(0, query);
            path = Uri.UnescapeDataString(path);

            if (path == "/3d")
            {
                WriteText(stream, "301 Moved Permanently", "text/plain", "", "Location: " + PagePrefix + "\r\n");
                return;
            }

            var relative = path.Substring(Math.Min(path.Length, PagePrefix.Length)).Replace('/', Path.DirectorySeparatorChar);
            if (relative == "")
                relative = "index.html";

            var root = Root;
            var full = Path.GetFullPath(Path.Combine(root, relative));
            if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(full))
            {
                WriteText(stream, "404 Not Found", "text/plain", "Not found: " + path);
                return;
            }

            string type;
            if (!types.TryGetValue(Path.GetExtension(full), out type))
                type = "application/octet-stream";

            var body = File.ReadAllBytes(full);
            var header = "HTTP/1.1 200 OK\r\nContent-Type: " + type + "\r\nContent-Length: " + body.Length +
                         "\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
            var bytes = Encoding.ASCII.GetBytes(header);
            stream.Write(bytes, 0, bytes.Length);
            stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private static void WriteText(Stream stream, string status, string type, string text, string extra = "")
        {
            var body = Encoding.UTF8.GetBytes(text);
            var header = "HTTP/1.1 " + status + "\r\nContent-Type: " + type + "; charset=utf-8\r\nContent-Length: " +
                         body.Length + "\r\n" + extra + "Connection: close\r\n\r\n";
            var bytes = Encoding.ASCII.GetBytes(header);
            stream.Write(bytes, 0, bytes.Length);
            stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        /// <summary>Accepts the websocket in <paramref name="head"/> and sends a snapshot every 100 ms until it closes.</summary>
        public static void Stream(TcpClient client, Stream stream, string head)
        {
            var key = Regex.Match(head, @"Sec-WebSocket-Key:\s*(\S+)", RegexOptions.IgnoreCase);
            if (!key.Success)
            {
                WriteText(stream, "400 Bad Request", "text/plain", "websocket only");
                return;
            }

            var accept = Convert.ToBase64String(SHA1.Create().ComputeHash(
                Encoding.ASCII.GetBytes(key.Groups[1].Value + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
            var handshake = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                            "Sec-WebSocket-Accept: " + accept + "\r\nServer: Mission Planner\r\n\r\n";
            var bytes = Encoding.ASCII.GetBytes(handshake);
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();

            try
            {
                while (client.Connected)
                {
                    // the page sends nothing but a close frame (opcode 8)
                    while (client.Available > 0)
                    {
                        var b = stream.ReadByte();
                        if (b == -1 || (b & 0x0f) == 0x8)
                            return;
                    }

                    WriteFrame(stream, Encoding.UTF8.GetBytes(Snapshot()));
                    Thread.Sleep(IntervalMs);
                }
            }
            catch (IOException)
            {
                // the page went away
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private static void WriteFrame(Stream stream, byte[] payload)
        {
            var header = new List<byte> {0x81}; // final text frame
            if (payload.Length <= 125)
            {
                header.Add((byte) payload.Length);
            }
            else if (payload.Length <= 0xffff)
            {
                header.Add(126);
                header.Add((byte) (payload.Length >> 8));
                header.Add((byte) payload.Length);
            }
            else
            {
                header.Add(127);
                for (var shift = 56; shift >= 0; shift -= 8)
                    header.Add((byte) ((long) payload.Length >> shift));
            }

            stream.Write(header.ToArray(), 0, header.Count);
            stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        /// <summary>The scene as JSON. Altitudes are metres, speeds metres per second.</summary>
        public static string Snapshot()
        {
            var vehicles = new List<object>();
            object home = null;
            var mission = new List<object>();
            object center = null;
            var traffic = new List<object>();

            try
            {
                var selected = MainV2.comPort?.MAV;
                foreach (var port in MainV2.Comports.ToArray())
                {
                    if (port?.BaseStream?.IsOpen != true)
                        continue;
                    foreach (var mav in port.MAVlist)
                    {
                        var cs = mav.cs;
                        if (cs.lat == 0 && cs.lng == 0)
                            continue;
                        vehicles.Add(new
                        {
                            id = mav.sysid + "-" + mav.compid,
                            sysid = mav.sysid,
                            compid = mav.compid,
                            selected = mav == selected,
                            type = mav.aptype.ToString(),
                            lat = cs.lat,
                            lng = cs.lng,
                            alt = cs.alt / CurrentState.multiplieralt,
                            altasl = cs.altasl / CurrentState.multiplieralt,
                            roll = cs.roll,
                            pitch = cs.pitch,
                            yaw = cs.yaw,
                            vn = cs.vx,
                            ve = cs.vy,
                            vd = cs.vz,
                            groundspeed = cs.groundspeed / CurrentState.multiplierspeed,
                            armed = cs.armed,
                            mode = cs.mode,
                        });
                    }
                }

                if (selected != null)
                {
                    var h = selected.cs.HomeLocation;
                    if (h != null && (h.Lat != 0 || h.Lng != 0))
                        home = new {lat = h.Lat, lng = h.Lng, alt = h.Alt};

                    foreach (var item in selected.wps.ToArray().OrderBy(a => a.Key))
                    {
                        var wp = (Locationwp) item.Value;
                        mission.Add(new
                        {
                            seq = item.Key, command = wp.id, frame = wp.frame, lat = wp.lat, lng = wp.lng,
                            alt = wp.alt
                        });
                    }
                }

                var map = GCSViews.FlightData.instance?.gMapControl1;
                if (map != null)
                    center = new {lat = map.Position.Lat, lng = map.Position.Lng};

                var planes = MainV2.instance?.adsbPlanes;
                if (planes != null)
                {
                    foreach (var p in planes.Values.ToArray())
                    {
                        var plane = p as adsb.PointLatLngAltHdg;
                        if (plane == null || plane.Time < DateTime.Now.AddMinutes(-1))
                            continue;
                        traffic.Add(new
                        {
                            id = plane.Tag, lat = plane.Lat, lng = plane.Lng, alt = plane.Alt,
                            heading = plane.Heading, threat = (int) plane.ThreatLevel
                        });
                    }
                }
            }
            catch (Exception ex)
            {
                // collections change under us on other threads; the next snapshot is 100 ms away
                log.Debug(ex);
            }

            return JsonConvert.SerializeObject(new
            {
                time = DateTime.UtcNow,
                vehicles,
                home,
                mission,
                center,
                adsb = traffic
            }, json);
        }
    }
}
