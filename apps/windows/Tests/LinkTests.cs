using System;

class LinkTests {
    static void Require(bool condition) {
        if (!condition) throw new Exception("Unexpected Windows pairing command");
    }
    public static void Main() {
        const string id = "69cca0ae-2386-40d6-85c4-8615f39b660f";
        const string command = "node connector.mjs link --url http://localhost:3000 --agent " + id;
        var link = Link.Parse(command);
        Require(link != null && link.Id == id && link.Origin == "http://localhost:3000");
        Require(link.Arguments == command.Substring(5) + " --control-stdin");
        Require(Link.Parse(command.Replace("http://localhost:3000", "https://lab.example.edu")) != null);
        foreach (string bad in new[] {
            "http://example.org", "http://localhost.evil.org", "https://bad/user",
            "https://user:pass@lab.example", "https://example.com#123", "https://x.test?x=y",
            "https://x.test&calc", "https://x.test --bin local.exe", "file:///tmp/local"
        }) Require(Link.Parse(command.Replace("http://localhost:3000", bad)) == null);
        Require(Link.Parse(command + " --dirs C:\\private") == null);
        Require(Link.Parse(command + "\r\nshutdown") == null);
        Require(Link.Parse(command.Replace(id, "bad-id")) == null);
        string confirmation = link.PairPrefix + new string('a', 64);
        Require(link.Fingerprint(confirmation) == "AAAAAAAA");
        Require(link.Fingerprint(confirmation.Replace(id,Guid.NewGuid().ToString())) == null);
        Require(link.Fingerprint(confirmation.Replace("3000","3001")) == null);
        Require(link.Fingerprint(confirmation + "?redirect=x") == null);
        Console.WriteLine("Pairing arguments, origin and fingerprint validation passed.");
    }
}
