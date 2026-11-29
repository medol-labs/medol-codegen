package <%= rootPackage %>.shared.security

import java.nio.charset.StandardCharsets
import java.util.UUID
import javax.crypto.spec.SecretKeySpec
import jakarta.servlet.http.HttpServletResponse
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.web.servlet.FilterRegistrationBean
import org.springframework.beans.factory.ObjectProvider
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.core.convert.converter.Converter
import org.springframework.core.Ordered
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.security.authentication.AbstractAuthenticationToken
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken
import org.springframework.security.config.Customizer
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity
import org.springframework.security.config.annotation.web.builders.HttpSecurity
import org.springframework.security.config.http.SessionCreationPolicy
import org.springframework.security.core.authority.SimpleGrantedAuthority
import org.springframework.security.crypto.factory.PasswordEncoderFactories
import org.springframework.security.crypto.password.PasswordEncoder
import org.springframework.security.oauth2.jose.jws.MacAlgorithm
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.security.oauth2.jwt.JwtDecoder
import org.springframework.security.oauth2.jwt.JwtValidators
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder
import org.springframework.security.oauth2.server.resource.web.DefaultBearerTokenResolver
import org.springframework.security.oauth2.server.resource.web.authentication.BearerTokenAuthenticationFilter
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher
import org.springframework.security.web.SecurityFilterChain
import org.springframework.web.cors.CorsConfiguration
import org.springframework.web.cors.CorsConfigurationSource
import org.springframework.web.filter.CorsFilter
import org.springframework.web.cors.UrlBasedCorsConfigurationSource

@Configuration
@EnableMethodSecurity
@EnableConfigurationProperties(MedolSecurityProperties::class)
class MedolSecurityConfiguration {
    @Bean
    fun passwordEncoder(): PasswordEncoder = PasswordEncoderFactories.createDelegatingPasswordEncoder()

    @Bean
    fun supabaseJwtVerifier(properties: MedolSecurityProperties): SupabaseJwtVerifier =
        SupabaseJwtVerifier(properties.supabase)

    @Bean
    fun medolJwtDecoder(properties: MedolSecurityProperties, supabase: SupabaseJwtVerifier): JwtDecoder {
        if (!properties.enabled || properties.provider.equals("local", ignoreCase = true)) {
            return localJwtDecoder(properties)
        }

        if (properties.provider.equals("supabase", ignoreCase = true)) {
            val supabaseDecoder = supabase.decoder
            return if (properties.portalSso.enabled) compositeJwtDecoder(supabaseDecoder, localJwtDecoder(properties)) else supabaseDecoder
        }

        throw IllegalArgumentException("Unsupported medol.security.provider: ${properties.provider}")
    }

    private fun localJwtDecoder(properties: MedolSecurityProperties): JwtDecoder =
        NimbusJwtDecoder
            .withSecretKey(secretKey(properties))
            .macAlgorithm(MacAlgorithm.HS256)
            .build()

    private fun compositeJwtDecoder(primary: JwtDecoder, fallback: JwtDecoder): JwtDecoder =
        object : JwtDecoder {
            override fun decode(token: String): Jwt =
                runCatching { primary.decode(token) }
                    .getOrElse { primaryFailure ->
                        runCatching { fallback.decode(token) }
                            .getOrElse { throw primaryFailure }
                    }
        }

    @Bean
    fun medolJwtAuthenticationConverter(
        currentUserJwtResolver: ObjectProvider<CurrentUserJwtResolver>,
    ): Converter<Jwt, AbstractAuthenticationToken> =
        Converter { jwt ->
            val fallbackUser = jwt.toCurrentUser()
            val currentUser = currentUserJwtResolver.ifAvailable
                ?.resolve(jwt, fallbackUser)
                ?: fallbackUser
            val authorities = currentUser.permissions
                .map { SimpleGrantedAuthority(it) }
                .toMutableList()

            authorities += currentUser.roles.map { SimpleGrantedAuthority("ROLE_$it") }

            MedolJwtAuthentication(currentUser, jwt, authorities)
        }

    @Bean
    fun medolSecurityFilterChain(
        http: HttpSecurity,
        properties: MedolSecurityProperties,
        internalTokenAuthenticationFilter: InternalTokenAuthenticationFilter,
        jwtDecoder: JwtDecoder,
        jwtAuthenticationConverter: Converter<Jwt, AbstractAuthenticationToken>,
    ): SecurityFilterChain {
        http.csrf { it.disable() }
        http.cors(Customizer.withDefaults())
        http.sessionManagement { it.sessionCreationPolicy(SessionCreationPolicy.STATELESS) }
        http.exceptionHandling { exceptions ->
            exceptions.authenticationEntryPoint { _, response, _ ->
                response.writeProblem(HttpServletResponse.SC_UNAUTHORIZED, "Unauthorized", "Authentication is required.")
            }
            exceptions.accessDeniedHandler { _, response, _ ->
                response.writeProblem(HttpServletResponse.SC_FORBIDDEN, "Forbidden", "Access is denied.")
            }
        }

        http.authorizeHttpRequests { requests ->
            requests
                .requestMatchers(HttpMethod.OPTIONS, "/**").permitAll()
                .requestMatchers(HttpMethod.GET, "/api/auth/admin-setup-status").permitAll()
                .requestMatchers(
                    "/api/auth/login",
                    "/api/auth/exchange-portal-jwt",
                    "/api/auth/setup-admin",
                    "/api/auth/setup-supabase-admin",
                    "/actuator/health",
                    "/actuator/info",
                    "/swagger-ui.html",
                    "/swagger-ui/**",
                    "/v3/api-docs/**",
                ).permitAll()

            if (properties.enabled) {
                requests.anyRequest().authenticated()
            } else {
                requests.anyRequest().permitAll()
            }
        }

        if (properties.enabled) {
            http.addFilterBefore(
                internalTokenAuthenticationFilter,
                BearerTokenAuthenticationFilter::class.java,
            )
            val bearerTokens = DefaultBearerTokenResolver()
            val supabaseSetup = PathPatternRequestMatcher.withDefaults()
                .matcher(HttpMethod.POST, "/api/auth/setup-supabase-admin")
            http.oauth2ResourceServer { oauth2 ->
                // The setup controller verifies the external JWT before an IAM identity exists.
                oauth2.bearerTokenResolver { request ->
                    if (supabaseSetup.matches(request)) null else bearerTokens.resolve(request)
                }
                oauth2.jwt { jwt ->
                    jwt.decoder(jwtDecoder)
                    jwt.jwtAuthenticationConverter(jwtAuthenticationConverter)
                }
            }
        }

        return http.build()
    }

    @Bean
    fun medolCorsConfigurationSource(properties: MedolSecurityProperties): CorsConfigurationSource {
        val configuration = CorsConfiguration()
        configuration.allowedOriginPatterns = properties.allowedOrigins
        configuration.allowedMethods = listOf("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")
        configuration.allowedHeaders = listOf("*")
        configuration.exposedHeaders = listOf("Authorization", "Location")
        configuration.allowCredentials = true
        configuration.maxAge = 3600

        return UrlBasedCorsConfigurationSource().also {
            it.registerCorsConfiguration("/**", configuration)
        }
    }

    @Bean
    fun medolCorsFilter(
        @Qualifier("medolCorsConfigurationSource") corsConfigurationSource: CorsConfigurationSource,
    ): FilterRegistrationBean<CorsFilter> =
        FilterRegistrationBean(CorsFilter(corsConfigurationSource)).also {
            it.order = Ordered.HIGHEST_PRECEDENCE
        }

    private fun secretKey(properties: MedolSecurityProperties): SecretKeySpec =
        SecretKeySpec(
            properties.jwtSecret.toByteArray(StandardCharsets.UTF_8),
            "HmacSHA256",
        )

    private fun Jwt.toCurrentUser(): CurrentUser {
        val id = runCatching { UUID.fromString(subject) }
            .getOrElse { UUID.nameUUIDFromBytes(subject.toByteArray(StandardCharsets.UTF_8)) }
        val organizationId = getClaimAsString("organizationId")
            ?.let { runCatching { UUID.fromString(it) }.getOrNull() }

        return CurrentUser(
            id = id,
            username = getClaimAsString("username") ?: getClaimAsString("email") ?: subject,
            organizationId = organizationId,
            roles = stringClaimSet("roles"),
            permissions = stringClaimSet("permissions"),
        )
    }

    private fun Jwt.stringClaimSet(name: String): Set<String> {
        val claim = claims[name] ?: return emptySet()
        return when (claim) {
            is String -> claim.split(',').map { it.trim() }.filter { it.isNotBlank() }.toSet()
            is Collection<*> -> claim.mapNotNull { it?.toString()?.trim() }.filter { it.isNotBlank() }.toSet()
            else -> emptySet()
        }
    }

    private fun HttpServletResponse.writeProblem(statusCode: Int, title: String, detail: String) {
        status = statusCode
        contentType = MediaType.APPLICATION_PROBLEM_JSON_VALUE
        characterEncoding = StandardCharsets.UTF_8.name()
        writer.write("""{"type":"about:blank","title":"$title","status":$statusCode,"detail":"$detail"}""")
    }
}

class MedolJwtAuthentication(
    user: CurrentUser,
    val jwt: Jwt,
    authorities: Collection<SimpleGrantedAuthority>,
) : UsernamePasswordAuthenticationToken(user, jwt.tokenValue, authorities)

class SupabaseJwtVerifier(properties: MedolSecurityProperties.Supabase) {
    internal val decoder: JwtDecoder by lazy {
        val issuer = properties.issuerUri.trim()
        val jwkSetUri = properties.jwkSetUri.trim()
        val builder = if (jwkSetUri.isNotBlank()) {
            NimbusJwtDecoder.withJwkSetUri(jwkSetUri)
        } else {
            require(issuer.isNotBlank()) {
                "medol.security.supabase.issuer-uri or jwk-set-uri is required when Supabase auth is enabled."
            }
            NimbusJwtDecoder.withIssuerLocation(issuer)
        }
        builder.jwsAlgorithm(SignatureAlgorithm.RS256)
            .jwsAlgorithm(SignatureAlgorithm.ES256)
            .build().also { decoder ->
                if (issuer.isNotBlank()) decoder.setJwtValidator(JwtValidators.createDefaultWithIssuer(issuer))
            }
    }

    fun decode(token: String): Jwt = decoder.decode(token)
}
