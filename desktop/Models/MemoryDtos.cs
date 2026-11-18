namespace UnifiedConsole.Desktop.Models;

public sealed class MemoryRecallResponse
{
    [JsonPropertyName("items")]
    public List<MemoryRecallItem> Items { get; set; } = new();

    [JsonPropertyName("block")]
    public string? Block { get; set; }

    [JsonPropertyName("mode")]
    public string? Mode { get; set; }

    [JsonPropertyName("tookMs")]
    public int TookMs { get; set; }
}

public sealed class MemoryRecallItem
{
    [JsonPropertyName("id")]
    public long Id { get; set; }

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("categorySeq")]
    public int? CategorySeq { get; set; }

    [JsonPropertyName("rel")]
    public string? Rel { get; set; }

    [JsonPropertyName("head")]
    public string Head { get; set; } = string.Empty;

    [JsonPropertyName("score")]
    public double Score { get; set; }

    [JsonPropertyName("author")]
    public string? Author { get; set; }

    [JsonPropertyName("authorName")]
    public string? AuthorName { get; set; }

    [JsonPropertyName("stale")]
    public bool Stale { get; set; }

    [JsonPropertyName("staleAgeDays")]
    public int? StaleAgeDays { get; set; }

    [JsonIgnore]
    public string AuthorDisplay =>
        !string.IsNullOrWhiteSpace(AuthorName) ? AuthorName! :
        !string.IsNullOrWhiteSpace(Author) ? Author! : "未记录作者";
}

public sealed class MemoryDetail
{
    [JsonPropertyName("id")]
    public long Id { get; set; }

    [JsonPropertyName("rel")]
    public string? Rel { get; set; }

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("tag")]
    public string? Tag { get; set; }

    [JsonPropertyName("mtime")]
    public string? Mtime { get; set; }

    [JsonPropertyName("summary")]
    public string? Summary { get; set; }

    [JsonPropertyName("body")]
    public string Body { get; set; } = string.Empty;

    [JsonPropertyName("bodyWithAttachments")]
    public string? BodyWithAttachments { get; set; }

    [JsonPropertyName("status")]
    public string? Status { get; set; }

    [JsonPropertyName("version")]
    public int Version { get; set; }

    [JsonPropertyName("source")]
    public string? Source { get; set; }

    [JsonPropertyName("author_id")]
    public string? AuthorId { get; set; }

    [JsonPropertyName("author_name")]
    public string? AuthorName { get; set; }

    [JsonPropertyName("domain")]
    public string? Domain { get; set; }

    [JsonPropertyName("tier")]
    public string? Tier { get; set; }

    [JsonPropertyName("importance")]
    public int Importance { get; set; }

    [JsonPropertyName("db")]
    public string? Db { get; set; }

    [JsonPropertyName("attachments")]
    public List<JsonElement> Attachments { get; set; } = new();

    [JsonPropertyName("stale")]
    public MemoryStaleInfo? Stale { get; set; }

    [JsonPropertyName("timeline")]
    public MemoryTimeline? Timeline { get; set; }

    [JsonIgnore]
    public string AuthorDisplay =>
        !string.IsNullOrWhiteSpace(AuthorName) ? AuthorName! :
        !string.IsNullOrWhiteSpace(AuthorId) ? AuthorId! : "未记录作者";
}

public sealed class MemoryStaleInfo
{
    [JsonPropertyName("stale")]
    public bool Stale { get; set; }

    [JsonPropertyName("ageDays")]
    public int? AgeDays { get; set; }

    [JsonPropertyName("note")]
    public string? Note { get; set; }
}

public sealed class MemoryTimeline
{
    [JsonPropertyName("lastRead")]
    public string? LastRead { get; set; }

    [JsonPropertyName("readCount")]
    public int ReadCount { get; set; }

    [JsonPropertyName("importedAt")]
    public string? ImportedAt { get; set; }

    [JsonPropertyName("updatedAt")]
    public string? UpdatedAt { get; set; }

    [JsonPropertyName("verifiedAt")]
    public string? VerifiedAt { get; set; }

    [JsonPropertyName("version")]
    public int Version { get; set; }
}

public sealed class MemoryCategoriesResponse
{
    [JsonPropertyName("domain")]
    public string Domain { get; set; } = "memory";

    [JsonPropertyName("categories")]
    public List<MemoryCategorySummary> Categories { get; set; } = new();
}

public sealed class MemoryCategorySummary
{
    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("n")]
    public int Count { get; set; }

    [JsonPropertyName("seq")]
    public int? Seq { get; set; }
}

public sealed class MemoryCategoryItemsResponse
{
    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("domain")]
    public string Domain { get; set; } = "memory";

    [JsonPropertyName("items")]
    public List<MemoryCategoryItem> Items { get; set; } = new();
}

public sealed class MemoryCategoryItem
{
    [JsonPropertyName("id")]
    public long Id { get; set; }

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("summary")]
    public string Summary { get; set; } = string.Empty;

    [JsonPropertyName("tag")]
    public string? Tag { get; set; }

    [JsonPropertyName("mtime")]
    public string? Mtime { get; set; }

    [JsonPropertyName("status")]
    public string? Status { get; set; }
}

public sealed class MemoryCatalogResponse
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("memory")]
    public CatalogSectionCount? Memory { get; set; }

    [JsonPropertyName("handover")]
    public CatalogSectionCount? Handover { get; set; }

    [JsonPropertyName("written")]
    public bool Written { get; set; }

    [JsonPropertyName("preview")]
    public string Preview { get; set; } = string.Empty;
}

public sealed class CatalogSectionCount
{
    [JsonPropertyName("count")]
    public int Count { get; set; }

    [JsonPropertyName("categories")]
    public int? Categories { get; set; }

    [JsonPropertyName("workspaces")]
    public int? Workspaces { get; set; }
}

// ── Real Agent Permanent Layer (/bucket/agent/*) DTOs ──

public sealed class AgentBucketListResponse
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("bucket")]
    public string Bucket { get; set; } = "agent";

    [JsonPropertyName("agentId")]
    public string AgentId { get; set; } = string.Empty;

    [JsonPropertyName("count")]
    public int Count { get; set; }

    [JsonPropertyName("items")]
    public List<AgentBucketMemo> Items { get; set; } = [];
}

public sealed class AgentBucketMemo
{
    [JsonPropertyName("id")]
    public long Id { get; set; }

    [JsonPropertyName("topic")]
    public string Topic { get; set; } = string.Empty;

    [JsonPropertyName("content")]
    public string Content { get; set; } = string.Empty;

    [JsonPropertyName("detail")]
    public string? Detail { get; set; }

    [JsonPropertyName("keywords")]
    public string? Keywords { get; set; }

    [JsonPropertyName("source_item_id")]
    public long? SourceItemId { get; set; }

    [JsonPropertyName("created_at")]
    public long CreatedAt { get; set; }

    [JsonPropertyName("updated_at")]
    public long? UpdatedAt { get; set; }

    [JsonPropertyName("status")]
    public string Status { get; set; } = "active";
}

public sealed class AgentBucketVersionsResponse
{
    public AgentBucketVersion? Current { get; init; }
    public List<AgentBucketVersion> History { get; init; } = [];
}

public sealed class AgentBucketVersion
{
    public int Version { get; init; }
    public string Content { get; init; } = string.Empty;
    public string? Detail { get; init; }
}

public sealed class AgentBucketStatsResponse
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("bucket")]
    public string Bucket { get; set; } = "agent";

    [JsonPropertyName("agentId")]
    public string AgentId { get; set; } = string.Empty;

    [JsonPropertyName("total")]
    public int Total { get; set; }

    [JsonPropertyName("active")]
    public int Active { get; set; }

    [JsonPropertyName("superseded")]
    public int Superseded { get; set; }
}

public sealed class AgentBucketInjectResponse
{
    public int Cap { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("bucket")]
    public string Bucket { get; set; } = "agent";

    [JsonPropertyName("agentId")]
    public string AgentId { get; set; } = string.Empty;

    [JsonPropertyName("text")]
    public string Text { get; set; } = string.Empty;

    [JsonPropertyName("chars")]
    public int Chars { get; set; }

    [JsonPropertyName("kept")]
    public int Kept { get; set; }

    [JsonPropertyName("dropped")]
    public int Dropped { get; set; }
}

// ── Mock-only models for Batch 2 endpoints (Permanent Layer, Background Jobs, Emotion, Closing Reminder) ──

public sealed class PermanentLayerVersion
{
    public int Version { get; init; }
    public string SlotLabel { get; init; } = string.Empty;
    public string UpdatedAt { get; init; } = string.Empty;
    public string UpdatedBy { get; init; } = string.Empty;
    public int UsedChars { get; init; }
    public int BudgetChars { get; init; }
    public string Content { get; init; } = string.Empty;
}

public sealed class MaintenanceTasksResponse
{
    public List<MaintenanceTaskDto> Tasks { get; init; } = [];
}

public sealed class MaintenanceTaskDto
{
    public string Id { get; init; } = string.Empty;
    public string Kind { get; init; } = string.Empty;
    public string State { get; init; } = string.Empty;
    public string? LeaseOwner { get; init; }
    public long CreatedAt { get; init; }
    public int Total { get; init; }
    public string? Error { get; init; }
    public JsonElement Result { get; init; }
}

public sealed class BackgroundJobItem
{
    public string JobId { get; init; } = string.Empty;
    public string Kind { get; init; } = string.Empty; // digest | dream
    public string Status { get; init; } = string.Empty; // queued | running | completed | failed
    public string ClaimedBy { get; init; } = string.Empty;
    public string CreatedAt { get; init; } = string.Empty;
    public string Summary { get; init; } = string.Empty;
    public string OutputDetail { get; init; } = string.Empty;
    public string SourceIds { get; init; } = string.Empty;
}

public sealed class EmotionSnapshot
{
    public string AgentId { get; init; } = string.Empty;
    public string MoodLabel { get; init; } = string.Empty;
    public double Valence { get; init; }
    public double Arousal { get; init; }
    public string Note { get; init; } = string.Empty;
    public List<EmotionTimelineEntry> Timeline { get; init; } = new();
    public bool EnableInjection { get; set; } = true;
    public double Sensitivity { get; set; } = 0.6;
}

public sealed class EmotionTimelineEntry
{
    public string Time { get; init; } = string.Empty;
    public string Mood { get; init; } = string.Empty;
    public string Trigger { get; init; } = string.Empty;
}

public sealed class ClosingReminderConfig
{
    public string AgentId { get; set; } = string.Empty;
    public bool Enabled { get; set; } = true;
    public int ToolCallThreshold { get; set; } = 12;
    public int CooldownMinutes { get; set; } = 15;
    public bool IncludeHandoffPrompt { get; set; } = true;
    public string MaintenanceWorkspace { get; set; } = string.Empty;
}
