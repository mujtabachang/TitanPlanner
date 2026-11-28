using System.ComponentModel;
using System.Globalization;
using System.IO;

namespace System.Drawing
{
    // Pre-serialized .resx resources (GenerateResourceUsePreserializedResources)
    // are read back with TypeDescriptor.GetConverter(type).ConvertFrom(...).
    // Designer images and icons are stored as byte[] and fonts as strings, so
    // without these converters every form with an embedded Bitmap, Icon or
    // Font fails in InitializeComponent with
    // "TypeConverter cannot convert from System.Byte[]" (or System.String).

    public class ImageConverter : TypeConverter
    {
        public override bool CanConvertFrom(ITypeDescriptorContext context, Type sourceType)
        {
            return sourceType == typeof(byte[]) || base.CanConvertFrom(context, sourceType);
        }

        public override object ConvertFrom(ITypeDescriptorContext context, CultureInfo culture, object value)
        {
            if (value is byte[] bytes)
                return new Bitmap(new MemoryStream(bytes));
            return base.ConvertFrom(context, culture, value);
        }

        public override bool CanConvertTo(ITypeDescriptorContext context, Type destinationType)
        {
            return destinationType == typeof(byte[]) || base.CanConvertTo(context, destinationType);
        }

        public override object ConvertTo(ITypeDescriptorContext context, CultureInfo culture, object value,
            Type destinationType)
        {
            if (destinationType == typeof(byte[]) && value is Image image)
            {
                using (var ms = new MemoryStream())
                {
                    image.Save(ms, Imaging.ImageFormat.Png);
                    return ms.ToArray();
                }
            }
            return base.ConvertTo(context, culture, value, destinationType);
        }
    }

    public class IconConverter : ImageConverter
    {
        public override object ConvertFrom(ITypeDescriptorContext context, CultureInfo culture, object value)
        {
            if (value is byte[] bytes)
                return new Icon(new MemoryStream(bytes));
            return base.ConvertFrom(context, culture, value);
        }
    }

    // Reads the invariant form the WinForms designer writes, for example
    // "Microsoft Sans Serif, 8.25pt" or "Segoe UI, 9pt, style=Bold, Italic".
    public class FontConverter : TypeConverter
    {
        public override bool CanConvertFrom(ITypeDescriptorContext context, Type sourceType)
        {
            return sourceType == typeof(string) || base.CanConvertFrom(context, sourceType);
        }

        public override object ConvertFrom(ITypeDescriptorContext context, CultureInfo culture, object value)
        {
            if (!(value is string text))
                return base.ConvertFrom(context, culture, value);

            text = text.Trim();
            if (text.Length == 0)
                return null;

            culture = culture ?? CultureInfo.CurrentCulture;
            var separator = culture.TextInfo.ListSeparator[0];
            var parts = text.Split(separator);
            if (parts.Length == 1 && separator != ',')
                parts = text.Split(',');

            var family = parts[0].Trim();
            var size = 8.25f;
            var unit = GraphicsUnit.Point;
            var style = FontStyle.Regular;

            for (var i = 1; i < parts.Length; i++)
            {
                var part = parts[i].Trim();
                if (part.Length == 0)
                    continue;

                if (part.StartsWith("style=", StringComparison.OrdinalIgnoreCase))
                {
                    style |= ParseStyle(part.Substring(6));
                    // the remaining parts are more style names: "style=Bold, Italic"
                    for (i++; i < parts.Length; i++)
                        style |= ParseStyle(parts[i]);
                    break;
                }

                if (TryParseSize(part, culture, out var parsedSize, out var parsedUnit))
                {
                    size = parsedSize;
                    unit = parsedUnit;
                }
            }

            return new Font(family, size, style, unit);
        }

        public override bool CanConvertTo(ITypeDescriptorContext context, Type destinationType)
        {
            return destinationType == typeof(string) || base.CanConvertTo(context, destinationType);
        }

        public override object ConvertTo(ITypeDescriptorContext context, CultureInfo culture, object value,
            Type destinationType)
        {
            if (destinationType == typeof(string) && value is Font font)
            {
                culture = culture ?? CultureInfo.CurrentCulture;
                var sep = culture.TextInfo.ListSeparator + " ";
                var text = font.Name + sep + font.Size.ToString(culture) + UnitSuffix(font.Unit);
                if (font.Style != FontStyle.Regular)
                    text += sep + "style=" + font.Style.ToString().Replace(",", culture.TextInfo.ListSeparator);
                return text;
            }
            return base.ConvertTo(context, culture, value, destinationType);
        }

        private static FontStyle ParseStyle(string name)
        {
            name = name.Trim();
            return Enum.TryParse(name, true, out FontStyle style) ? style : FontStyle.Regular;
        }

        private static readonly (string suffix, GraphicsUnit unit)[] Units =
        {
            ("pt", GraphicsUnit.Point), ("px", GraphicsUnit.Pixel), ("world", GraphicsUnit.World),
            ("display", GraphicsUnit.Display), ("doc", GraphicsUnit.Document), ("in", GraphicsUnit.Inch),
            ("mm", GraphicsUnit.Millimeter),
        };

        private static bool TryParseSize(string part, CultureInfo culture, out float size, out GraphicsUnit unit)
        {
            unit = GraphicsUnit.Point;
            var number = part;
            foreach (var (suffix, u) in Units)
            {
                if (part.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
                {
                    number = part.Substring(0, part.Length - suffix.Length).Trim();
                    unit = u;
                    break;
                }
            }

            return float.TryParse(number, NumberStyles.Float, culture, out size) ||
                   float.TryParse(number, NumberStyles.Float, CultureInfo.InvariantCulture, out size);
        }

        private static string UnitSuffix(GraphicsUnit unit)
        {
            foreach (var (suffix, u) in Units)
                if (u == unit)
                    return suffix;
            return "pt";
        }
    }
}
