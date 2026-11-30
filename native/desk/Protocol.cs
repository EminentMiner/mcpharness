using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Globalization;

namespace McpDesk
{
    public class DeskException : Exception
    {
        public string Code { get; private set; }

        public DeskException(string code, string message) : base(message)
        {
            Code = code;
        }
    }

    public static class Protocol
    {
        private const int MaxFrameSize = 32 * 1024 * 1024;

        public static Dictionary<string, object> ReadFrame(Stream input)
        {
            byte[] lenBuf = new byte[4];
            int totalRead = 0;
            while (totalRead < 4)
            {
                int r = input.Read(lenBuf, totalRead, 4 - totalRead);
                if (r == 0)
                {
                    if (totalRead == 0) return null;
                    throw new DeskException("DESK_PROTOCOL", "Unexpected EOF while reading frame length.");
                }
                totalRead += r;
            }

            int length = BitConverter.ToInt32(lenBuf, 0);
            if (length < 0 || length > MaxFrameSize)
            {
                throw new DeskException("DESK_PROTOCOL", "Invalid frame length: " + length);
            }

            byte[] bodyBuf = new byte[length];
            totalRead = 0;
            while (totalRead < length)
            {
                int r = input.Read(bodyBuf, totalRead, length - totalRead);
                if (r == 0)
                {
                    throw new DeskException("DESK_PROTOCOL", "Unexpected EOF while reading frame body.");
                }
                totalRead += r;
            }

            string json = Encoding.UTF8.GetString(bodyBuf);
            object parsed = MiniJson.Parse(json);
            Dictionary<string, object> dict = parsed as Dictionary<string, object>;
            if (dict == null)
            {
                throw new DeskException("DESK_PROTOCOL", "Request JSON root must be an object.");
            }
            return dict;
        }

        public static void WriteFrame(Stream output, object responseObject)
        {
            string json = MiniJson.Serialize(responseObject);
            byte[] bodyBuf = Encoding.UTF8.GetBytes(json);
            int length = bodyBuf.Length;
            byte[] lenBuf = BitConverter.GetBytes(length);

            output.Write(lenBuf, 0, 4);
            output.Write(bodyBuf, 0, length);
            output.Flush();
        }
    }

    public static class MiniJson
    {
        public static object Parse(string json)
        {
            if (json == null) return null;
            int index = 0;
            return ParseValue(json, ref index);
        }

        private static object ParseValue(string json, ref int index)
        {
            SkipWhitespace(json, ref index);
            if (index >= json.Length) return null;

            char c = json[index];
            if (c == '{') return ParseObject(json, ref index);
            if (c == '[') return ParseArray(json, ref index);
            if (c == '"') return ParseString(json, ref index);
            if (c == 't' || c == 'f') return ParseBoolean(json, ref index);
            if (c == 'n') return ParseNull(json, ref index);
            if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber(json, ref index);

            throw new DeskException("DESK_PROTOCOL", "Unexpected character at index " + index + ": " + c);
        }

        private static void SkipWhitespace(string json, ref int index)
        {
            while (index < json.Length)
            {
                char c = json[index];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n')
                {
                    index++;
                }
                else
                {
                    break;
                }
            }
        }

        private static Dictionary<string, object> ParseObject(string json, ref int index)
        {
            Dictionary<string, object> dict = new Dictionary<string, object>();
            index++;
            SkipWhitespace(json, ref index);

            if (index < json.Length && json[index] == '}')
            {
                index++;
                return dict;
            }

            while (index < json.Length)
            {
                SkipWhitespace(json, ref index);
                if (json[index] != '"')
                {
                    throw new DeskException("DESK_PROTOCOL", "Expected string key in object at index " + index);
                }

                string key = ParseString(json, ref index);
                SkipWhitespace(json, ref index);

                if (index >= json.Length || json[index] != ':')
                {
                    throw new DeskException("DESK_PROTOCOL", "Expected ':' after key in object at index " + index);
                }
                index++;

                object val = ParseValue(json, ref index);
                dict[key] = val;

                SkipWhitespace(json, ref index);
                if (index < json.Length && json[index] == ',')
                {
                    index++;
                    continue;
                }
                else if (index < json.Length && json[index] == '}')
                {
                    index++;
                    return dict;
                }
                else
                {
                    throw new DeskException("DESK_PROTOCOL", "Expected ',' or '}' in object at index " + index);
                }
            }

            throw new DeskException("DESK_PROTOCOL", "Unterminated object");
        }

        private static List<object> ParseArray(string json, ref int index)
        {
            List<object> list = new List<object>();
            index++;
            SkipWhitespace(json, ref index);

            if (index < json.Length && json[index] == ']')
            {
                index++;
                return list;
            }

            while (index < json.Length)
            {
                object val = ParseValue(json, ref index);
                list.Add(val);

                SkipWhitespace(json, ref index);
                if (index < json.Length && json[index] == ',')
                {
                    index++;
                    continue;
                }
                else if (index < json.Length && json[index] == ']')
                {
                    index++;
                    return list;
                }
                else
                {
                    throw new DeskException("DESK_PROTOCOL", "Expected ',' or ']' in array at index " + index);
                }
            }

            throw new DeskException("DESK_PROTOCOL", "Unterminated array");
        }

        private static string ParseString(string json, ref int index)
        {
            index++;
            StringBuilder sb = new StringBuilder();
            while (index < json.Length)
            {
                char c = json[index++];
                if (c == '"')
                {
                    return sb.ToString();
                }
                if (c == '\\')
                {
                    if (index >= json.Length) break;
                    char esc = json[index++];
                    if (esc == '"') sb.Append('"');
                    else if (esc == '\\') sb.Append('\\');
                    else if (esc == '/') sb.Append('/');
                    else if (esc == 'b') sb.Append('\b');
                    else if (esc == 'f') sb.Append('\f');
                    else if (esc == 'n') sb.Append('\n');
                    else if (esc == 'r') sb.Append('\r');
                    else if (esc == 't') sb.Append('\t');
                    else if (esc == 'u')
                    {
                        if (index + 4 <= json.Length)
                        {
                            string hex = json.Substring(index, 4);
                            index += 4;
                            int charCode;
                            if (int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out charCode))
                            {
                                sb.Append((char)charCode);
                            }
                        }
                    }
                }
                else
                {
                    sb.Append(c);
                }
            }
            throw new DeskException("DESK_PROTOCOL", "Unterminated string");
        }

        private static bool ParseBoolean(string json, ref int index)
        {
            if (index + 4 <= json.Length && string.Compare(json, index, "true", 0, 4, StringComparison.Ordinal) == 0)
            {
                index += 4;
                return true;
            }
            if (index + 5 <= json.Length && string.Compare(json, index, "false", 0, 5, StringComparison.Ordinal) == 0)
            {
                index += 5;
                return false;
            }
            throw new DeskException("DESK_PROTOCOL", "Invalid boolean at index " + index);
        }

        private static object ParseNull(string json, ref int index)
        {
            if (index + 4 <= json.Length && string.Compare(json, index, "null", 0, 4, StringComparison.Ordinal) == 0)
            {
                index += 4;
                return null;
            }
            throw new DeskException("DESK_PROTOCOL", "Invalid null at index " + index);
        }

        private static object ParseNumber(string json, ref int index)
        {
            int startIndex = index;
            if (json[index] == '-') index++;
            while (index < json.Length && char.IsDigit(json[index])) index++;
            bool isDouble = false;
            if (index < json.Length && json[index] == '.')
            {
                isDouble = true;
                index++;
                while (index < json.Length && char.IsDigit(json[index])) index++;
            }
            if (index < json.Length && (json[index] == 'e' || json[index] == 'E'))
            {
                isDouble = true;
                index++;
                if (index < json.Length && (json[index] == '+' || json[index] == '-')) index++;
                while (index < json.Length && char.IsDigit(json[index])) index++;
            }

            string numStr = json.Substring(startIndex, index - startIndex);
            if (isDouble)
            {
                double dVal;
                if (double.TryParse(numStr, NumberStyles.Float, CultureInfo.InvariantCulture, out dVal))
                {
                    return dVal;
                }
            }
            else
            {
                long lVal;
                if (long.TryParse(numStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out lVal))
                {
                    return lVal;
                }
            }
            throw new DeskException("DESK_PROTOCOL", "Invalid number: " + numStr);
        }

        public static string Serialize(object value)
        {
            StringBuilder sb = new StringBuilder();
            SerializeValue(value, sb);
            return sb.ToString();
        }

        private static void SerializeValue(object value, StringBuilder sb)
        {
            if (value == null)
            {
                sb.Append("null");
            }
            else if (value is bool)
            {
                sb.Append(((bool)value) ? "true" : "false");
            }
            else if (value is string)
            {
                SerializeString((string)value, sb);
            }
            else if (value is int || value is long || value is short || value is sbyte ||
                     value is uint || value is ulong || value is ushort || value is byte)
            {
                sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
            }
            else if (value is float || value is double)
            {
                sb.Append(Convert.ToDouble(value, CultureInfo.InvariantCulture).ToString("R", CultureInfo.InvariantCulture));
            }
            else if (value is decimal)
            {
                sb.Append(((decimal)value).ToString(CultureInfo.InvariantCulture));
            }
            else
            {
                System.Collections.IDictionary dict = value as System.Collections.IDictionary;
                if (dict != null)
                {
                    sb.Append('{');
                    bool first = true;
                    foreach (object key in dict.Keys)
                    {
                        if (!first) sb.Append(',');
                        first = false;
                        SerializeString(Convert.ToString(key, CultureInfo.InvariantCulture), sb);
                        sb.Append(':');
                        SerializeValue(dict[key], sb);
                    }
                    sb.Append('}');
                    return;
                }

                System.Collections.IEnumerable enumerable = value as System.Collections.IEnumerable;
                if (enumerable != null)
                {
                    sb.Append('[');
                    bool first = true;
                    foreach (object item in enumerable)
                    {
                        if (!first) sb.Append(',');
                        first = false;
                        SerializeValue(item, sb);
                    }
                    sb.Append(']');
                    return;
                }

                SerializeString(value.ToString(), sb);
            }
        }

        private static void SerializeString(string s, StringBuilder sb)
        {
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\b') sb.Append("\\b");
                else if (c == '\f') sb.Append("\\f");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < ' ')
                {
                    sb.Append("\\u");
                    sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                }
                else
                {
                    sb.Append(c);
                }
            }
            sb.Append('"');
        }
    }

    public static class JsonExtensions
    {
        public static string GetString(this Dictionary<string, object> dict, string key, string defaultValue)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val is string)
            {
                return (string)val;
            }
            return defaultValue;
        }

        public static int GetInt(this Dictionary<string, object> dict, string key, int defaultValue)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val))
            {
                if (val is long) return (int)(long)val;
                if (val is int) return (int)val;
                if (val is double) return (int)(double)val;
            }
            return defaultValue;
        }

        public static double GetDouble(this Dictionary<string, object> dict, string key, double defaultValue)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val))
            {
                if (val is double) return (double)val;
                if (val is long) return (double)(long)val;
                if (val is int) return (double)(int)val;
            }
            return defaultValue;
        }

        public static bool GetBool(this Dictionary<string, object> dict, string key, bool defaultValue)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val is bool)
            {
                return (bool)val;
            }
            return defaultValue;
        }

        public static Dictionary<string, object> GetDict(this Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val))
            {
                return val as Dictionary<string, object>;
            }
            return null;
        }

        public static List<object> GetList(this Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val))
            {
                return val as List<object>;
            }
            return null;
        }
    }
}
