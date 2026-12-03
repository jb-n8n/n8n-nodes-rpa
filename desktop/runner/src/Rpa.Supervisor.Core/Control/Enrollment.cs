using System.Net;
using System.Text;

namespace Rpa.Supervisor.Core.Control;

/// <summary>An enrollment did not go through. Code is RPA Control's error code when its answer had one; Status the HTTP
/// status when there was an answer. The message names neither the token nor anything RPA Control or a proxy wrote.</summary>
public sealed class EnrollmentException(string message, int? status = null, string? code = null) : Exception(message)
{
    public int? Status { get; } = status;
    public string? Code { get; } = code;
}

/// <summary>
/// Enrolling a machine with RPA Control (docs/reference/rpa-control-protocol.md, Enrollment): POST /v1/enroll with the
/// enrollment token, the machine's name, the new key's public key and its proof, the signature with purpose enroll over
/// the audience (from the URL given, never from an answer), the name, the public key and the SHA-256 of the token. The
/// answer gives the machine id, the pool and the status; any status but active counts as not active. All tries and
/// their answers get AnswerLimit together; only an answer 503 not_leader is tried again. The token goes only into the
/// request body, made once: no log line, message or exception holds it.
/// </summary>
public static class Enrollment
{
    /// <summary>How long the request and the whole answer may take (the protocol's ConnectTimeoutMs), well within the
    /// installer's two minutes for the whole enrollment.</summary>
    public static readonly TimeSpan AnswerLimit = TimeSpan.FromMilliseconds(ControlProtocol.ConnectTimeoutMs);

    private const string NotAUrl = "RPA Control's URL is not one: give its https address, such as https://rpa.example.com";

    /// <summary>RPA Control's URL as an enrollment takes it: one with an audience (ControlSignatures.AudienceOf) and the
    /// scheme https or wss, the only ones the connector dials. Throws EnrollmentException otherwise, the same for every
    /// URL refused (plain http to localhost has an audience, but the connector would never connect to it).</summary>
    public static Uri ServiceUrl(string url)
    {
        try
        {
            ControlSignatures.AudienceOf(url);
            var service = new Uri(url);
            if (service.Scheme is "https" or "wss") return service;
        }
        catch (Exception e) when (e is ControlProtocolException or UriFormatException)
        {
        }
        throw new EnrollmentException(NotAUrl);
    }

    /// <summary>Enrolls the key under the name. Throws EnrollmentException when the token is not an enrollment token
    /// (before anything is sent), when RPA Control cannot be reached, refuses, does not answer within AnswerLimit, or
    /// answers with something that does not parse. An answer 503 not_leader (the connection reached the replica that
    /// does not lead, which spent and kept nothing) is the one answer tried again: the same body, on a new connection,
    /// after NotLeaderRetryMs plus a random part, while the next try starts within AnswerLimit of the first. The body is
    /// made once (the token is read once, into it, and the proof covers no time or nonce), so every try is the same
    /// enrollment.</summary>
    /// <param name="time">The clock of AnswerLimit and of the waits; the system's when null.</param>
    /// <param name="random">A number from 0 up to (not including) 1 for each wait; Random.Shared's when null.</param>
    public static async Task<EnrollAnswer> EnrollAsync(HttpMessageInvoker http, Uri service, string token, string name, IMachineKey key,
        ISupervisorLog log, CancellationToken ct, TimeProvider? time = null, Func<double>? random = null)
    {
        string audience;
        string body;
        try
        {
            audience = ControlSignatures.AudienceOf(service);
            ControlSignatures.ParseSecret(SecretKinds.EnrollmentToken, token);
            var proof = key.Sign(ControlSignatures.EnrollText(audience, name, key.PublicKey, ControlSignatures.SecretHash(token)));
            body = ControlMessages.EnrollBody(token, name, key.PublicKey, proof);
        }
        catch (ControlProtocolException e)
        {
            // The field's name, never its value.
            throw new EnrollmentException(e.Field == "secret"
                ? $"The enrollment token is not one: {EnrollmentInput.Describe(token)}; one starts with rpa_et_ and has 43 more characters. Copy it again from RPA Control."
                : $"The enrollment cannot be made: {e.Message}");
        }

        var url = new UriBuilder(new Uri(service, ControlProtocol.EnrollPath))
        {
            Scheme = service.Scheme is "wss" or "https" ? Uri.UriSchemeHttps : Uri.UriSchemeHttp,
            Port = service.Port,
        }.Uri;
        var clock = time ?? TimeProvider.System;
        var next = random ?? Random.Shared.NextDouble;
        // AnswerLimit holds for all tries together, from the first.
        var started = clock.GetTimestamp();
        using var limit = new CancellationTokenSource(AnswerLimit, clock);
        using var answering = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token);
        for (var tries = 1; ; tries++)
        {
            var (answer, wait) = await TryAsync(http, url, body, audience, name, tries, clock, started, next, log, limit, answering, ct);
            if (answer is not null) return answer;
            log.Info($"RPA Control answered the enrollment as {name} with HTTP 503 not_leader (the replica it reached does not lead); it sends it again in {wait} ms.");
            await Task.Delay(TimeSpan.FromMilliseconds(wait), clock, answering.Token);
        }
    }

    /// <summary>One try of an enrollment, on a connection of its own (Connection: close): the answer, or the wait before
    /// the next try when RPA Control answered 503 not_leader and the next try starts within AnswerLimit of the first
    /// (ControlReconnect.NotLeaderAgainMs). Throws EnrollmentException on anything else. The body is the one made for
    /// this enrollment: every try sends the same token, name, key and proof.</summary>
    private static async Task<(EnrollAnswer? Answer, long Wait)> TryAsync(HttpMessageInvoker http, Uri url, string body, string audience, string name,
        int tries, TimeProvider clock, long started, Func<double> random, ISupervisorLog log, CancellationTokenSource limit,
        CancellationTokenSource answering, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        request.Headers.ConnectionClose = true;
        EnrollmentException NoAnswer()
        {
            var silent = $"RPA Control at {audience} did not answer the enrollment as {name} within {AnswerLimit.TotalSeconds:0} s";
            log.Failure(null, $"{silent}.");
            return new EnrollmentException($"{silent}. It may have enrolled the machine all the same: see whether control machines on RPA Control lists {name} before you enroll it again.");
        }
        HttpResponseMessage response;
        try
        {
            response = await http.SendAsync(request, answering.Token);
        }
        catch (OperationCanceledException) when (limit.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            throw NoAnswer();
        }
        catch (Exception e) when (e is HttpRequestException or IOException or TaskCanceledException && !ct.IsCancellationRequested)
        {
            var reason = $"RPA Control at {audience} could not be reached ({ControlConnector.Describe(e)})";
            log.Failure(null, $"The enrollment as {name} failed: {reason}.");
            throw new EnrollmentException($"{reason}.");
        }

        using (response)
        {
            var status = (int)response.StatusCode;
            var ok = response.StatusCode == HttpStatusCode.OK;
            // A refusal's body is read up to MaxRefusalBodyBytes; a longer one is not an error body of the protocol.
            string text;
            try
            {
                text = await ReadAsync(response, ok ? ControlProtocol.MaxControlMessageBytes : ControlProtocol.MaxRefusalBodyBytes, answering.Token);
            }
            catch (OperationCanceledException) when (limit.IsCancellationRequested && !ct.IsCancellationRequested)
            {
                throw NoAnswer();
            }
            if (!ok)
            {
                string? code = null;
                try
                {
                    code = ControlMessages.ParseErrorAnswer(text).Error;
                }
                catch (ControlProtocolException)
                {
                    // Not RPA Control's answer (a proxy's page): the status alone.
                }
                var elapsed = (long)clock.GetElapsedTime(started).TotalMilliseconds;
                if (ControlReconnect.NotLeaderAgainMs(status, elapsed, (long)AnswerLimit.TotalMilliseconds, random(), bodyRead: true, code) is { } wait)
                    return (null, wait);
                var refused = $"RPA Control at {audience} refused the enrollment as {name}: HTTP {status}{(code is null ? " without an RPA Control error (a proxy's answer?)" : $" {code}")}";
                if (tries > 1 && status == 503 && code == ControlErrors.NotLeader)
                    refused += $" to all {tries} tries within {AnswerLimit.TotalSeconds:0} s (no replica it reached leads)";
                log.Failure(null, $"{refused}.");
                throw new EnrollmentException($"{refused}.", status, code);
            }
            EnrollAnswer answer;
            try
            {
                answer = ControlMessages.ParseEnrollAnswer(text);
            }
            catch (ControlProtocolException e)
            {
                var wrong = $"RPA Control at {audience} answered the enrollment with something that is not valid ({e.Field})";
                log.Failure(null, $"{wrong}.");
                throw new EnrollmentException($"{wrong}.", status);
            }
            log.Info($"This machine is enrolled with RPA Control at {audience} as {answer.Name} in pool {answer.Pool}: machine id {answer.MachineId}, status {answer.Status}.");
            return (answer, 0);
        }
    }

    /// <summary>Whether the machine may connect: active, and nothing else.</summary>
    public static bool IsActive(EnrollAnswer answer) => answer.Status == EnrollStatuses.Active;

    // At most max bytes of the answer; more is cut off (and then does not parse).
    private static async Task<string> ReadAsync(HttpResponseMessage response, int max, CancellationToken ct)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        var buffer = new byte[max];
        var read = 0;
        int n;
        while (read < buffer.Length && (n = await stream.ReadAsync(buffer.AsMemory(read), ct)) > 0) read += n;
        return Encoding.UTF8.GetString(buffer, 0, read);
    }
}
