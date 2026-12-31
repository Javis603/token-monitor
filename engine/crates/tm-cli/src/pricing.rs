use anyhow::Result;
pub(super) fn lookup(
    model_id: &str,
    json: bool,
    provider: Option<&str>,
    billing_provider: Option<&str>,
    strict: bool,
) -> Result<()> {
    use tm_core::pricing::PricingService;
    use tokio::runtime::Runtime;

    if model_id.eq_ignore_ascii_case("refresh") {
        if provider.is_some() || billing_provider.is_some() || strict {
            anyhow::bail!(
                "pricing refresh does not accept model query or override-validation options"
            );
        }
        let report = Runtime::new()?
            .block_on(PricingService::refresh())
            .map_err(anyhow::Error::msg)?;
        if json {
            println!("{}", serde_json::to_string_pretty(&report)?);
        } else {
            for source in &report.sources {
                if let Some(error) = &source.error {
                    eprintln!("{}: {}", source.source, error);
                } else {
                    println!("{}: cached {} models", source.source, source.models);
                }
            }
        }
        if !report.succeeded() {
            anyhow::bail!(
                "Some pricing catalogs could not be refreshed; previous caches were retained"
            );
        }
        return Ok(());
    }

    // An explicitly supplied invalid channel must not become "no filter".
    // Validate before loading configuration or enumerating local usage rows.
    let billing_provider = billing_provider
        .map(|raw| {
            tm_core::sessions::normalize_billing_provider(raw).ok_or_else(|| {
                anyhow::anyhow!("--billing-provider must be nonempty and cannot be \"unknown\"")
            })
        })
        .transpose()?;
    let billing_provider = billing_provider.as_deref();

    if model_id.eq_ignore_ascii_case("list-overrides") {
        return run_pricing_list_overrides(json);
    }

    if model_id.eq_ignore_ascii_case("validate-overrides") {
        let overrides = tm_core::pricing::custom::CustomPricing::load_from_default_path();
        let valid = overrides.diagnostics().is_empty();
        if json {
            println!(
                "{}",
                serde_json::to_string_pretty(
                    &serde_json::json!({"valid": valid, "count": overrides.len(), "diagnostics": overrides.diagnostics()})
                )?
            );
        } else {
            println!(
                "Custom pricing: {} ({} usable rules)",
                if valid { "valid" } else { "invalid" },
                overrides.len()
            );
        }
        if strict && !valid {
            std::process::exit(1);
        }
        return Ok(());
    }

    if model_id.eq_ignore_ascii_case("explain") {
        if provider.is_some() {
            anyhow::bail!("--source/--provider applies to model queries; explain reports the active local pricing configuration");
        }
        let svc = PricingService::load_cached_any_age().unwrap_or_else(|| {
            PricingService::new_with_custom(
                tm_core::pricing::custom::CustomPricing::load_from_default_path(),
                std::collections::HashMap::new(),
                std::collections::HashMap::new(),
            )
        });
        let messages = Runtime::new()?
            .block_on(
                tm_core::parse_local_unified_messages_for_pricing_diagnostics(
                    tm_core::LocalParseOptions {
                        use_env_roots: true,
                        ..Default::default()
                    },
                    Some(&svc),
                ),
            )
            .map_err(anyhow::Error::msg)?;
        let explanations: Vec<_> = messages
            .iter()
            .filter(|message| {
                billing_provider.is_none_or(|id| message.billing_identity.id() == Some(id))
            })
            .map(|message| svc.explain_message(message))
            .collect();
        if json {
            println!("{}", serde_json::to_string_pretty(&explanations)?);
        } else {
            for row in explanations {
                print!("{} / {} billing={} {:?}: ${:.8} source={} scope={} matched={} normalized={} base ×{} coverage={}", row.client, row.raw_model_id, row.billing_provider_id.as_deref().unwrap_or("unknown"), row.estimate_status, row.final_estimate, row.price_source.as_deref().unwrap_or("unpriced"), row.scope, row.matched_model_id.as_deref().unwrap_or("none"), row.normalized, row.effective_multiplier, row.coverage);
                if !row.coverage && !row.uncovered_buckets.is_empty() {
                    print!(" uncovered={}", row.uncovered_buckets.join(","));
                }
                if let Some(gap) = row.submission_safety_gap {
                    print!(" submission_safety_gap={}", gap.as_str());
                }
                println!();
            }
        }
        return Ok(());
    }

    let provider_normalized = provider.map(|p| p.to_lowercase());
    if let Some(ref p) = provider_normalized {
        if p != "custom" && p != "litellm" && p != "openrouter" && p != "models.dev" {
            println!("\n  Invalid provider: {}", provider.unwrap_or(""));
            println!("  Valid providers: custom, litellm, openrouter, models.dev\n");
            std::process::exit(1);
        }
    }

    let rt = Runtime::new()?;
    let result = match rt.block_on(async {
        // A billing label selects custom rules, not a public catalog namespace.
        let context = tm_core::pricing::PricingContext {
            upstream_hint: None,
            ..tm_core::pricing::PricingContext::explicit(model_id, billing_provider)
        };
        // A private custom-only query must not contact public catalogs.
        let local = PricingService::new_with_custom(
            tm_core::pricing::custom::CustomPricing::load_from_default_path(),
            std::collections::HashMap::new(),
            std::collections::HashMap::new(),
        );
        if provider_normalized.as_deref() == Some("custom") {
            return Ok::<_, String>(local.lookup_context(&context, Some("custom")));
        }
        if provider_normalized.is_none() {
            if let Some(result) = local.lookup_context(&context, Some("custom")) {
                return Ok(Some(result));
            }
        }
        let svc = PricingService::get_or_init().await?;
        Ok::<_, String>(svc.lookup_context(&context, provider_normalized.as_deref()))
    }) {
        Ok(result) => result,
        Err(err) => {
            if json {
                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct ErrorOutput {
                    error: String,
                    model_id: String,
                }
                println!(
                    "{}",
                    serde_json::to_string_pretty(&ErrorOutput {
                        error: err,
                        model_id: model_id.to_string(),
                    })?
                );
                std::process::exit(1);
            }
            return Err(anyhow::anyhow!(err));
        }
    };

    {
        match result {
            Some(pricing) => {
                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct PricingValues {
                    input_cost_per_token: f64,
                    output_cost_per_token: f64,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    cache_read_input_token_cost: Option<f64>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    cache_creation_input_token_cost: Option<f64>,
                }

                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct PricingOutput {
                    model_id: String,
                    matched_key: String,
                    source: String,
                    billing_provider_id: Option<String>,
                    scope: &'static str,
                    matched_provider_id: Option<String>,
                    rate_basis: &'static str,
                    missing_rates: Vec<&'static str>,
                    all_rates: tm_core::pricing::ModelPricing,
                    resolution: ResolutionOutput,
                    pricing: PricingValues,
                }

                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct ResolutionOutput {
                    kind: &'static str,
                    candidate_count: usize,
                    price_consensus: bool,
                    exact_model_identity: bool,
                    alias_applied: bool,
                    normalized: bool,
                    stripped: bool,
                    submission_safe: bool,
                }

                let output = PricingOutput {
                    model_id: model_id.to_string(),
                    billing_provider_id: billing_provider
                        .and_then(tm_core::sessions::normalize_billing_provider),
                    scope: if pricing.source == "Custom" {
                        if pricing.matched_provider_id.is_some() {
                            "provider"
                        } else {
                            "global"
                        }
                    } else {
                        "upstream"
                    },
                    matched_provider_id: pricing.matched_provider_id,
                    rate_basis: "base",
                    missing_rates: {
                        let mut missing = Vec::new();
                        if pricing.pricing.input_cost_per_token.is_none() {
                            missing.push("input");
                        }
                        if pricing.pricing.output_cost_per_token.is_none() {
                            missing.push("output");
                        }
                        if pricing.pricing.cache_read_input_token_cost.is_some()
                            && pricing.pricing.cache_creation_input_token_cost.is_none()
                        {
                            missing.push("cache_creation");
                        }
                        missing
                    },
                    all_rates: pricing.pricing.clone(),
                    matched_key: pricing.matched_key,
                    source: pricing.source,
                    resolution: ResolutionOutput {
                        kind: pricing.evidence.kind.as_str(),
                        candidate_count: pricing.evidence.candidate_count,
                        price_consensus: pricing.evidence.price_consensus,
                        exact_model_identity: pricing.evidence.exact_model_identity,
                        alias_applied: pricing.evidence.alias_applied,
                        normalized: pricing.evidence.normalized,
                        stripped: pricing.evidence.stripped,
                        submission_safe: pricing.evidence.is_submission_safe(),
                    },
                    pricing: PricingValues {
                        input_cost_per_token: pricing.pricing.input_cost_per_token.unwrap_or(0.0),
                        output_cost_per_token: pricing.pricing.output_cost_per_token.unwrap_or(0.0),
                        cache_read_input_token_cost: pricing.pricing.cache_read_input_token_cost,
                        cache_creation_input_token_cost: pricing
                            .pricing
                            .cache_creation_input_token_cost,
                    },
                };

                println!("{}", serde_json::to_string_pretty(&output)?);
            }
            None => {
                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct ErrorOutput {
                    error: String,
                    model_id: String,
                }

                let output = ErrorOutput {
                    error: "Model not found".to_string(),
                    model_id: model_id.to_string(),
                };

                println!("{}", serde_json::to_string_pretty(&output)?);
                std::process::exit(1);
            }
        }
    }
    Ok(())
}
fn run_pricing_list_overrides(_json: bool) -> Result<()> {
    use tm_core::pricing::custom::CustomPricing;
    use tm_core::pricing::ModelPricing;

    fn per_million(value: Option<f64>) -> Option<f64> {
        value.map(|v| v * 1_000_000.0)
    }

    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OverrideEntry {
        model_id: String,
        provider_id: Option<String>,
        scope: &'static str,
        rates: ModelPricing,
        #[serde(skip_serializing_if = "Option::is_none")]
        input_cost_per_million_tokens: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_cost_per_million_tokens: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cache_read_input_token_cost_per_million_tokens: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cache_creation_input_token_cost_per_million_tokens: Option<f64>,
    }

    fn entry(provider_id: Option<&str>, model_id: &str, pricing: &ModelPricing) -> OverrideEntry {
        OverrideEntry {
            model_id: model_id.to_string(),
            provider_id: provider_id.map(str::to_string),
            scope: if provider_id.is_some() {
                "provider"
            } else {
                "global"
            },
            rates: pricing.clone(),
            input_cost_per_million_tokens: per_million(pricing.input_cost_per_token),
            output_cost_per_million_tokens: per_million(pricing.output_cost_per_token),
            cache_read_input_token_cost_per_million_tokens: per_million(
                pricing.cache_read_input_token_cost,
            ),
            cache_creation_input_token_cost_per_million_tokens: per_million(
                pricing.cache_creation_input_token_cost,
            ),
        }
    }

    let path = CustomPricing::default_path();
    let overrides = CustomPricing::load_from_path(&path);
    let mut entries: Vec<OverrideEntry> = overrides
        .all_entries()
        .map(|(provider_id, model_id, pricing)| entry(provider_id, model_id, pricing))
        .collect();
    entries.sort_by(|a, b| (&a.provider_id, &a.model_id).cmp(&(&b.provider_id, &b.model_id)));

    {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Output {
            path: String,
            count: usize,
            models: Vec<OverrideEntry>,
        }

        println!(
            "{}",
            serde_json::to_string_pretty(&Output {
                path: path.display().to_string(),
                count: entries.len(),
                models: entries,
            })?
        );
    }
    Ok(())
}
