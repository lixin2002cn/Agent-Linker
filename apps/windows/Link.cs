using System;
using System.Text.RegularExpressions;

// This is the same non-secret command as the website's terminal instructions.
// Never execute pasted text. Parse only the origin and Agent ID.
public sealed class Link {
    public string Origin { get; private set; }
    public string Id { get; private set; }
    public string PairPrefix { get { return Origin + "/#/connect/" + Id + "/"; } }
    public string Arguments {
        get { return "connector.mjs link --url " + Origin + " --agent " + Id + " --control-stdin"; }
    }

    public static Link Parse(string text) {
        Match m = Regex.Match(text.Trim(),
            @"\Anode connector\.mjs link --url (https?://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?) --agent ([a-fA-F0-9-]{36})\z");
        Uri uri;
        Guid guid;
        if (!m.Success || !Guid.TryParseExact(m.Groups[2].Value, "D", out guid) ||
            !Uri.TryCreate(m.Groups[1].Value, UriKind.Absolute, out uri) ||
            uri.GetLeftPart(UriPartial.Authority) != m.Groups[1].Value ||
            (uri.Scheme != "https" && uri.Host != "localhost")) return null;
        return new Link { Origin = m.Groups[1].Value, Id = guid.ToString("D") };
    }

    public string Fingerprint(string line) {
        if (!line.StartsWith(PairPrefix, StringComparison.Ordinal)) return null;
        string hash = line.Substring(PairPrefix.Length);
        return Regex.IsMatch(hash, @"\A[0-9a-f]{64}\z") ? hash.Substring(0, 8).ToUpperInvariant() : null;
    }
}
